import 'dotenv/config';
import { HttpError } from '../middleware/errorHandler.js';
import { supabase } from '../config/supabase.js';
import { whatsappService } from './whatsapp.service.js';
import { verificationService } from './verification.service.js';
import { whatsappLifecycleService, MATCH_PAYMENT_AMOUNT_NGN, naira } from './whatsappLifecycle.service.js';
import { emailService } from './email.service.js';
import { SIDO_SYSTEM_PROMPT, SIDO_TOOLS } from '../knowledge/sido.js';
import { phoneLookupVariants, normalizePhoneToE164, normalizeAnyPhoneToE164 } from '../utils/normalizePhone.js';
import { getSiteBaseUrl } from '../config/site.js';
import { createCoRentingLinkToken } from './coRentingLinkToken.service.js';
import type { StatusChangeProfileInput } from './whatsappLifecycle.service.js';

const OPENAI_API_KEY = process.env.OPENAI_API_KEY ?? '';
const OPENAI_BASE_URL = process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1';
const OPENAI_MODEL = process.env.OPENAI_MODEL ?? 'gpt-4o-mini';
const OPENAI_TEMPERATURE = Number(process.env.OPENAI_TEMPERATURE ?? 0.7);
const OPENAI_MAX_TOKENS = Number(process.env.OPENAI_MAX_TOKENS ?? 300);
const SIDO_MAX_HISTORY = Number(process.env.SIDO_MAX_HISTORY ?? 30);
/** Randomized composing delay before Sido's reply lands (ms) — simulates typing. */
const SIDO_REPLY_DELAY_MIN_MS = Number(process.env.SIDO_REPLY_DELAY_MIN_MS ?? 800);
const SIDO_REPLY_DELAY_MAX_MS = Number(process.env.SIDO_REPLY_DELAY_MAX_MS ?? 1800);
/** When true, a human handover pauses Sido for that phone until resumed. */
const SIDO_HANDOVER_PAUSE_BOT = process.env.SIDO_HANDOVER_PAUSE_BOT === 'true';
/** Stale handovers auto-resume the bot after this window. */
const SIDO_HANDOVER_AUTO_RESUME_MS =
  Number(process.env.SIDO_HANDOVER_AUTO_RESUME_HOURS ?? 24) * 60 * 60 * 1000;
const OTP_RESEND_COOLDOWN_MS =
  Number(process.env.SIDO_OTP_RESEND_COOLDOWN_SECONDS ?? 30) * 1000;

/** Templates Sido uses to tell a user their profile status changed (admin action). */
const PROFILE_PAUSED_TEMPLATE_NAME =
  process.env.WHATSAPP_PROFILE_PAUSED_TEMPLATE_NAME ?? 'profile_paused';
const PROFILE_PAUSED_TEMPLATE_LANG =
  process.env.WHATSAPP_PROFILE_PAUSED_TEMPLATE_LANG ?? 'en';
const PROFILE_PAUSED_TEMPLATE_ENABLED =
  process.env.WHATSAPP_PROFILE_PAUSED_TEMPLATE_ENABLED !== 'false';

const PROFILE_SUSPENDED_TEMPLATE_NAME =
  process.env.WHATSAPP_PROFILE_SUSPENDED_TEMPLATE_NAME ?? 'profile_suspended';
const PROFILE_SUSPENDED_TEMPLATE_LANG =
  process.env.WHATSAPP_PROFILE_SUSPENDED_TEMPLATE_LANG ?? 'en';
const PROFILE_SUSPENDED_TEMPLATE_ENABLED =
  process.env.WHATSAPP_PROFILE_SUSPENDED_TEMPLATE_ENABLED !== 'false';

const PROFILE_ACTIVATED_TEMPLATE_NAME =
  process.env.WHATSAPP_PROFILE_ACTIVATED_TEMPLATE_NAME ?? 'activate_roommate_profile';
const PROFILE_ACTIVATED_TEMPLATE_LANG =
  process.env.WHATSAPP_PROFILE_ACTIVATED_TEMPLATE_LANG ?? 'en';
const PROFILE_ACTIVATED_TEMPLATE_ENABLED =
  process.env.WHATSAPP_PROFILE_ACTIVATED_TEMPLATE_ENABLED !== 'false';

/** Template confirming a successful matching-fee payment (admin-flagged status). */
const PAYMENT_CONFIRMATION_TEMPLATE_NAME =
  process.env.WHATSAPP_PAYMENT_CONFIRMATION_TEMPLATE_NAME ?? 'payment_confirmation';
const PAYMENT_CONFIRMATION_TEMPLATE_LANG =
  process.env.WHATSAPP_PAYMENT_CONFIRMATION_TEMPLATE_LANG ?? 'en';
const PAYMENT_CONFIRMATION_TEMPLATE_ENABLED =
  process.env.WHATSAPP_PAYMENT_CONFIRMATION_TEMPLATE_ENABLED !== 'false';

/** Template notifying a user their profile was reactivated (admin-flagged status). */
const PROFILE_REACTIVATED_TEMPLATE_NAME =
  process.env.WHATSAPP_PROFILE_REACTIVATED_TEMPLATE_NAME ?? 'profile_reactivated_notice';
const PROFILE_REACTIVATED_TEMPLATE_LANG =
  process.env.WHATSAPP_PROFILE_REACTIVATED_TEMPLATE_LANG ?? 'en';
const PROFILE_REACTIVATED_TEMPLATE_ENABLED =
  process.env.WHATSAPP_PROFILE_REACTIVATED_TEMPLATE_ENABLED !== 'false';

interface ConversationRow {
  phone: string;
  handed_off: boolean;
  handed_off_at: string | null;
}

interface HistoryMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
}

interface CoRentingProfileRef {
  id: string;
  fullName: string | null;
}

interface RegisteredAccount {
  id: string;
  full_name: string | null;
  role: string;
  whatsapp_verified: boolean;
}

/**
 * Sido — Roommates NG's WhatsApp AI assistant.
 *
 * Engages free-form text conversations with users who message the business
 * number. Conversation history is stored in sido_messages and trimmed to the
 * latest N messages per call. The model may trigger two tools:
 *   - send_registration_invite  -> sends a CTA button linking to the website
 *                                  profile-creation page
 *   - request_human_handover    -> notifies support of a soft handover; the bot
 *                                  keeps replying unless SIDO_HANDOVER_PAUSE_BOT
 *                                  is enabled (then it pauses until resumed)
 *
 * The bot never runs on a timer — it only ever replies immediately after an
 * inbound message, which is always inside the user's open 24-hour window.
 */
export class SidoBotService {
  /** Whether Sido is configured to run at all (key present + not disabled). */
  get enabled(): boolean {
    return process.env.SIDO_BOT_ENABLED !== 'false' && Boolean(OPENAI_API_KEY);
  }

  async handleInboundText(
    phoneE164: string,
    name: string,
    text: string,
    context?: string,
    options?: { skipUserLog?: boolean },
  ): Promise<void> {
    const conversation = await this.ensureConversation(phoneE164);
    // Optional situational context (e.g. the user just tapped a welcome
    // template button) is recorded as a system message BEFORE the user's
    // message so ordering in history is deterministic.
    if (context) await this.logMessage(phoneE164, 'system', context);
    if (!options?.skipUserLog) await this.logMessage(phoneE164, 'user', text);
    await this.touchConversation(phoneE164);

    // When handover pausing is on, a human agent owns a handed-off chat and
    // Sido stays silent — except stale handovers auto-resume so chats never die.
    if (SIDO_HANDOVER_PAUSE_BOT && conversation.handed_off) {
      if (this.isHandoverStale(conversation)) {
        await this.resumeConversation(phoneE164);
        console.log(`[sido] ${phoneE164} handover stale; bot auto-resumed`);
      } else {
        console.log(`[sido] ${phoneE164} is handed off to a human; bot stays silent`);
        return;
      }
    }

    const history = await this.loadHistory(phoneE164, SIDO_MAX_HISTORY);
    const profile = await this.findProfileByPhone(phoneE164);
    let account: RegisteredAccount | null = null;
    try {
      account = await this.findAccountByPhone(phoneE164);
    } catch (err) {
      console.error('[sido] failed to look up account:', err);
    }
    const registered = profile !== null || account !== null;
    const coRentingProfile = profile
      ? { id: profile.id, fullName: profile.full_name }
      : null;

    // A paused or suspended profile can't use the normal assistant flow. Short
    // circuit with a canned Sido reply that states the status and points the
    // user to the official support line and email.
    if (profile && (profile.status === 'paused' || profile.status === 'suspended')) {
      const reply = this.buildPausedSuspendedReply(name, profile.status);

      if (SIDO_REPLY_DELAY_MAX_MS > SIDO_REPLY_DELAY_MIN_MS) {
        const delay =
          SIDO_REPLY_DELAY_MIN_MS +
          Math.random() * (SIDO_REPLY_DELAY_MAX_MS - SIDO_REPLY_DELAY_MIN_MS);
        await this.sleep(delay);
      }

      await whatsappService.sendText(phoneE164, reply);
      await this.logMessage(phoneE164, 'assistant', reply);
      return;
    }

    let reply: string;
    try {
      reply = await this.complete(phoneE164, name, registered, history, coRentingProfile, account);
    } catch (err) {
      console.error('[sido] LLM call failed:', err);
      reply =
        "Sorry, I hit a small snag just now 🙈 Can you repeat that? Or type 'talk to human' and a person will help you.";
    }

    // Simulate a human typing: randomized pause before the reply lands.
    if (SIDO_REPLY_DELAY_MAX_MS > SIDO_REPLY_DELAY_MIN_MS) {
      const delay =
        SIDO_REPLY_DELAY_MIN_MS +
        Math.random() * (SIDO_REPLY_DELAY_MAX_MS - SIDO_REPLY_DELAY_MIN_MS);
      await this.sleep(delay);
    }

    await whatsappService.sendText(phoneE164, reply);
    await this.logMessage(phoneE164, 'assistant', reply);
  }

  /** Resumes the bot for a conversation after a human agent closes the chat. */
  async resumeConversation(phoneE164: string, name?: string): Promise<void> {
    const now = new Date().toISOString();
    await supabase
      .from('sido_conversations')
      .update({ handed_off: false, resolved_at: now })
      .eq('phone', phoneE164);

    const { error } = await supabase
      .from('sido_human_handovers')
      .update({ status: 'resolved', resolved_at: now })
      .eq('phone', phoneE164)
      .eq('status', 'open');

    if (error) {
      throw new HttpError(500, `Failed to resolve handover: ${error.message}`);
    }

    if (name) {
      await whatsappService.sendText(
        phoneE164,
        `Hi ${name}, I'm Sido 👋 I'm back — how can I help you?`,
      );
    }
  }

  // ---------------------------------------------------------------
  // LLM plumbing
  // ---------------------------------------------------------------

  private async complete(
    phoneE164: string,
    name: string,
    registered: boolean,
    history: HistoryMessage[],
    coRentingProfile: CoRentingProfileRef | null,
    account: RegisteredAccount | null,
  ): Promise<string> {
    if (!OPENAI_API_KEY) {
      throw new Error('OPENAI_API_KEY is not configured');
    }

    const system = this.buildSystemPrompt(name, registered, coRentingProfile, account);

    const res = await fetch(`${OPENAI_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${OPENAI_API_KEY}`,
      },
      body: JSON.stringify({
        model: OPENAI_MODEL,
        temperature: OPENAI_TEMPERATURE,
        max_tokens: OPENAI_MAX_TOKENS,
        messages: [{ role: 'system', content: system }, ...history],
        tools: SIDO_TOOLS,
        tool_choice: 'auto',
      }),
    });

    const data = (await res.json().catch(() => ({}))) as {
      error?: { message?: string };
      choices?: Array<{ message?: { content?: string | null; tool_calls?: Array<{ function?: { name?: string; arguments?: string } }> } }>;
    };

    if (!res.ok) {
      throw new Error(`OpenAI error (HTTP ${res.status}): ${data.error?.message ?? 'unknown'}`);
    }

    const message = data.choices?.[0]?.message;
    if (!message) throw new Error('OpenAI returned no message');

    const toolCall = message.tool_calls?.[0];
    if (toolCall?.function?.name) {
      return this.runTool(
        phoneE164,
        name,
        toolCall.function.name,
        toolCall.function.arguments ?? '{}',
        coRentingProfile,
      );
    }

    const content = typeof message.content === 'string' ? message.content.trim() : '';
    if (content) return content;
    throw new Error('OpenAI returned empty content');
  }

  private buildSystemPrompt(
    name: string,
    registered: boolean,
    coRentingProfile: CoRentingProfileRef | null,
    account: RegisteredAccount | null,
  ): string {
    const status = coRentingProfile
      ? '- The user is already registered (a roommate profile exists). Do not push registration; reassure them their profile is active and they will be notified on WhatsApp when a match is found.'
      : account
        ? "- The user has a FairNest account linked to this WhatsApp number but no roommate-matching profile. Do not push the registration CTA. Help with their account, ambassador onboarding, or verification instead."
        : "- The user is NOT registered yet. If they ask about joining or want the registration form, use the send_registration_invite tool.";

    const baseUrl = getSiteBaseUrl();
    const coRentingHubUrl = coRentingProfile
      ? this.buildProfileLink('/co-renting-hub', coRentingProfile)
      : `${baseUrl}/co-renting-hub`;
    const prompt = SIDO_SYSTEM_PROMPT.replace(/{{CO_RENTING_HUB_URL}}/g, coRentingHubUrl);

    return `${prompt}

CURRENT USER CONTEXT
- User's name (from WhatsApp profile): ${name || 'unknown'}
- Registration status: ${registered ? 'registered' : 'not registered'}
- FairNest account on this number: ${account ? `yes (role: ${account.role}, phone verified: ${account.whatsapp_verified})` : 'no'}
${status}`;
  }

  // ---------------------------------------------------------------
  // Tool execution
  // ---------------------------------------------------------------

  private async runTool(
    phoneE164: string,
    name: string,
    toolName: string,
    argsJson: string,
    coRentingProfile: CoRentingProfileRef | null,
  ): Promise<string> {
    if (toolName === 'send_registration_invite') {
      try {
        await this.sendRegistrationInvite(phoneE164);
        return "I've sent you the link to create your profile 👆 Tap 'Create your profile' to get started 😊";
      } catch (err) {
        console.error('[sido] failed to send registration link:', err);
        return "Sorry, I couldn't send the registration link just now 🙈 Please try again in a moment, or type 'talk to human' if you'd like a person to help you.";
      }
    }

    if (toolName === 'generate_verification_code') {
      return this.generateVerificationCode(phoneE164);
    }

    if (toolName === 'send_update_request_link') {
      return this.sendUpdateRequestLink(phoneE164);
    }

    if (toolName === 'request_payment_link') {
      // Resolve which fee type the user wants. The model is instructed to always
      // pass 'type'; if it didn't (or passed something unknown), ask the user to
      // clarify rather than guessing which payment link to generate.
      let feeType: 'matching' | 'rental_registration' | undefined;
      try {
        const parsed = JSON.parse(argsJson ?? '{}') as { type?: unknown };
        const raw = String(parsed.type ?? '').trim();
        if (raw === 'shared_apartment_matching_fee') feeType = 'matching';
        else if (raw === 'rental_registration_fee') feeType = 'rental_registration';
      } catch {
        // keep feeType undefined
      }

      if (!feeType) {
        const clarify =
          "Sure! Just to be sure — which payment link would you like me to generate? 🤔\n\n" +
          '1️⃣ *Shared Apartment matching fee* — the one-time ₦2,750 roommate/flatmate matching service fee.\n' +
          '2️⃣ *Property rental service registration fee* — the one-time ₦30,000 registration fee (40% off ₦50,000) needed to activate your rental-service account.\n\n' +
          'Reply with 1 or 2 and I’ll send the right link 👍';
        await whatsappService.sendText(phoneE164, clarify);
        await this.logMessage(phoneE164, 'assistant', clarify);
        return clarify;
      }

      try {
        await whatsappLifecycleService.issueStandaloneServiceFeeLink(phoneE164, name, feeType);
        const label =
          feeType === 'rental_registration'
            ? 'rental-service registration-fee'
            : 'service-fee';
        await this.logMessage(
          phoneE164,
          'assistant',
          `Sent the ${label} payment link (Paystack CTA).`,
        );
      } catch (err) {
        console.error('[sido] failed to issue payment link:', err);
        const fallback =
          "Sorry, I couldn't generate your payment link just now 🙈 Please try again in a moment, or type 'talk to human' for help.";
        await whatsappService.sendText(phoneE164, fallback);
        await this.logMessage(phoneE164, 'assistant', fallback);
      }
      return "Your payment link is ready 👆 Tap 'Pay now' on the button above to complete payment. Once paid, you'll get a receipt by email and your account will be activated. Need help? Just type 'talk to human'.";
    }

    if (toolName === 'send_co_renting_hub_link') {
      return this.sendCoRentingHubLink(phoneE164, coRentingProfile);
    }

    if (toolName === 'request_human_handover') {
      let summary = '';
      try {
        const parsed = JSON.parse(argsJson ?? '{}') as { summary?: unknown };
        summary = String(parsed.summary ?? '').trim().slice(0, 200);
      } catch {
        // keep empty summary
      }
      await this.performHandover(phoneE164, name, summary);
      return "Alright — I've put you through to a person on our team. A human agent will reply right here on WhatsApp shortly 🙂";
    }

    throw new Error(`Unknown Sido tool: ${toolName}`);
  }

  private async performHandover(phoneE164: string, name: string, summary: string) {
    // Only silence the bot for this conversation when pausing is enabled.
    // In development the bot keeps replying; the handover still records a
    // ticket and pings support so a human can jump in when ready.
    if (SIDO_HANDOVER_PAUSE_BOT) {
      await supabase
        .from('sido_conversations')
        .update({ handed_off: true, handed_off_at: new Date().toISOString() })
        .eq('phone', phoneE164);
    }

    const { error } = await supabase
      .from('sido_human_handovers')
      .insert({ phone: phoneE164, summary, status: 'open' });

    if (error) {
      throw new HttpError(500, `Failed to record handover: ${error.message}`);
    }

    emailService
      .sendHumanHandover({ phone: phoneE164, name: name || 'Unknown', summary })
      .catch((err) => console.error('[sido] failed to email handover:', err));
  }

  /** Sends the "Create your profile" CTA button pointing at the website. */
  private async sendRegistrationInvite(phoneE164: string): Promise<void> {
    await whatsappService.sendCtaUrlButton({
      to: phoneE164,
      displayText: 'Create your profile',
      url: `${getSiteBaseUrl()}/`,
      header: 'Create your profile 🏠',
      body: 'Set up your Roommates NG profile on the website — it takes under 2 minutes.',
    });
  }

  private async generateVerificationCode(phoneE164: string): Promise<string> {
    const account = await this.findAccountByPhone(phoneE164);
    if (!account) {
      return "I couldn't find a FairNest account linked to this WhatsApp number, so I can't generate a verification code yet. If your account uses another number, let me know — or type 'talk to human' for help.";
    }

    const { data: latest, error: lookupError } = await supabase
      .from('verification_codes')
      .select('created_at')
      .eq('user_id', account.id)
      .eq('channel', 'whatsapp')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (lookupError) {
      throw new HttpError(500, `Failed to check verification code: ${lookupError.message}`);
    }
    if (latest && Date.now() - new Date(latest.created_at).getTime() < OTP_RESEND_COOLDOWN_MS) {
      return "I just sent you a verification code — please check this chat first 🙏 If it didn't arrive, try again in a few seconds.";
    }

    try {
      await verificationService.issueWhatsappCode(account.id, async (code) => {
        await whatsappService.sendText(
          phoneE164,
          `Your FairNest verification code is *${code}* 👆\n\nEnter it on your dashboard to verify your phone number. It expires in 10 minutes — please don't share it with anyone.`,
        );
      });
    } catch (err) {
      console.error('[sido] failed to generate verification code:', err);
      if (err instanceof HttpError && err.statusCode === 409) {
        return "There's no phone number on your account yet. Please add one in your dashboard, then ask me again.";
      }
      return "Sorry, I couldn't generate your verification code just now 🙈 Please try again in a moment, or type 'talk to human' for help.";
    }

    return "I've sent your verification code on WhatsApp 👆 Enter it on your dashboard to verify your phone number. It expires in 10 minutes.";
  }

  private async sendLinkCta(
    phoneE164: string,
    opts: {
      url: string;
      displayText: string;
      header: string;
      body: string;
      label: string;
      success: string;
      fallback: string;
    },
  ): Promise<string> {
    try {
      await whatsappService.sendCtaUrlButton({
        to: phoneE164,
        displayText: opts.displayText,
        url: opts.url,
        header: opts.header,
        body: opts.body,
      });
      return opts.success;
    } catch (err) {
      console.error(`[sido] failed to send ${opts.label} link:`, err);
      try {
        await whatsappService.sendText(phoneE164, `Here's the ${opts.label}: ${opts.url}`);
        return opts.fallback;
      } catch (textErr) {
        console.error(`[sido] failed to send ${opts.label} link as text:`, textErr);
        return `Sorry, I couldn't send the ${opts.label} just now 🙈 Please try again in a moment, or type 'talk to human' if you'd like a person to help you.`;
      }
    }
  }

  /** Builds a tokenized website URL for a known roommate profile. */
  private buildProfileLink(path: string, profile: CoRentingProfileRef): string {
    const params = new URLSearchParams();
    params.set('token', createCoRentingLinkToken(profile.id));
    params.set('name', profile.fullName ?? '');
    return `${getSiteBaseUrl()}${path}?${params.toString()}`;
  }

  /** Sends the single co-renting hub CTA button with the two options on the page. */
  private async sendCoRentingHubLink(
    phoneE164: string,
    profile: CoRentingProfileRef | null,
  ): Promise<string> {
    if (!profile) {
      return "It looks like you don't have a roommate profile with us yet. Please register if you haven't already, or contact our support team for help.";
    }

    return this.sendLinkCta(phoneE164, {
      url: this.buildProfileLink('/co-renting-hub', profile),
      displayText: 'Open Co-Renting Hub',
      header: 'Co-Renting Hub 🤝',
      body: 'Join the Co-Renters Pool or browse registered members who want to combine budgets — both options are on the hub page.',
      label: 'co-renting hub',
      success:
        "I've sent you the co-renting hub 👆 Tap 'Open Co-Renting Hub' to fill the form (tribe, short intro, ideal flatmate) or browse members looking to pool budgets. Please meet in public first and never send rent to a personal account 😊",
      fallback:
        "I've sent you the co-renting hub above 👆 On the page you can join the pool or browse members looking to combine budgets. Please meet in public first and never send rent to a personal account 😊",
    });
  }

  /**
   * Builds a personalized /update-request deep link for the requesting user
   * and sends it as a clickable text message. The profile is looked up by the
   * WhatsApp sender's phone number; the link is pre-filled with the user's
   * stored phone, state, budget range and preferred locations so the form can
   * be pre-populated on the website.
   */
  private async sendUpdateRequestLink(phoneE164: string): Promise<string> {
    const profile = await this.findProfileForUpdateLink(phoneE164);

    if (!profile) {
      try {
        await this.sendRegistrationInvite(phoneE164);
      } catch (err) {
        console.error('[sido] failed to send registration link:', err);
      }
      return "I couldn't find an active roommate request on this number, so I've sent you the registration link instead 👆 Once you're registered, just message me and I'll get you the update link 😊";
    }

    const params = new URLSearchParams();
    params.set('phone', profile.phone_number);
    params.set('state', profile.state);
    params.set('minBudget', String(profile.budget_min));
    params.set('maxBudget', String(profile.budget_max));
    params.set('locations', (profile.preferred_locations ?? []).join(','));

    const url = `${getSiteBaseUrl()}/update-request?${params.toString()}`;

    try {
      await whatsappService.sendText(
        phoneE164,
        `Here's your link to update your roommate request 🔗\n${url}\n\nYou can adjust your budget and preferred locations there. Your state (${profile.state}) stays fixed for same-state matching.`,
      );
    } catch (err) {
      console.error('[sido] failed to send update-request link:', err);
      return "Sorry, I couldn't send the update link just now 🙈 Please try again in a moment, or type 'talk to human' if you'd like a person to help you.";
    }

    return "I've sent your update link above 👆 Tap it to edit your budget and preferred locations 😊";
  }

  /**
   * Looks up the fields needed to build the update-request link for a phone
   * number. Returns null when no roommate profile exists for the number.
   */
  private async findProfileForUpdateLink(
    phoneE164: string,
  ): Promise<{
    phone_number: string;
    state: string;
    budget_min: number;
    budget_max: number;
    preferred_locations: string[] | null;
  } | null> {
    const variants = phoneLookupVariants(phoneE164);

    const { data, error } = await supabase
      .from('roommate_profiles')
      .select('phone_number, state, budget_min, budget_max, preferred_locations')
      .in('phone_number', variants)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) {
      throw new HttpError(500, `Failed to look up profile: ${error.message}`);
    }
    return (data as
      | {
          phone_number: string;
          state: string;
          budget_min: number;
          budget_max: number;
          preferred_locations: string[] | null;
        }
      | null) ?? null;
  }

  // ---------------------------------------------------------------
  // Persistence
  // ---------------------------------------------------------------

  private async ensureConversation(phoneE164: string): Promise<ConversationRow> {
    const { data, error } = await supabase
      .from('sido_conversations')
      .upsert({ phone: phoneE164 }, { onConflict: 'phone' })
      .select('phone, handed_off, handed_off_at')
      .single();

    if (error || !data) {
      throw new HttpError(500, `Failed to open conversation: ${error?.message}`);
    }
    return data as ConversationRow;
  }

  private isHandoverStale(conversation: ConversationRow): boolean {
    if (!conversation.handed_off_at) return true;
    return (
      Date.now() - new Date(conversation.handed_off_at).getTime() >=
      SIDO_HANDOVER_AUTO_RESUME_MS
    );
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async touchConversation(phoneE164: string) {
    const { error } = await supabase
      .from('sido_conversations')
      .update({ last_message_at: new Date().toISOString() })
      .eq('phone', phoneE164);
    if (error) {
      console.error('[sido] failed to touch conversation:', error.message);
    }
  }

  private async logMessage(phoneE164: string, role: string, content: string) {
    const { error } = await supabase
      .from('sido_messages')
      .insert({ phone: phoneE164, role, content });
    if (error) {
      console.error('[sido] failed to log message:', error.message);
    }
  }

  async recordInboundCommand(phoneE164: string, text: string): Promise<void> {
    await this.ensureConversation(phoneE164);
    await this.logMessage(phoneE164, 'user', text);
    await this.touchConversation(phoneE164);
  }

  async recordAssistantReply(phoneE164: string, text: string): Promise<void> {
    if (!text) return;
    await this.ensureConversation(phoneE164);
    await this.logMessage(phoneE164, 'assistant', text);
    await this.touchConversation(phoneE164);
  }

  /** Formats a budget range as "lo - hi" (in thousands), matching Sido's voice. */
  private budgetRangeLabel(min: number, max: number): string {
    const kMin = Math.round(min / 1000);
    const kMax = Math.round(max / 1000);
    const lo = Number.isFinite(kMin) ? kMin : 0;
    const hi = Number.isFinite(kMax) && kMax > lo ? kMax : lo;
    return hi > lo ? `${lo} - ${hi}` : `${lo}`;
  }

  private async loadHistory(phoneE164: string, limit: number): Promise<HistoryMessage[]> {
    const { data, error } = await supabase
      .from('sido_messages')
      .select('role, content')
      .eq('phone', phoneE164)
      .in('role', ['user', 'assistant', 'system'])
      .order('created_at', { ascending: false })
      .limit(limit);

    if (error) {
      throw new HttpError(500, `Failed to load conversation history: ${error.message}`);
    }

    return ((data ?? []) as Array<{ role: string; content: string }>)
      .map((m) => ({ role: m.role as HistoryMessage['role'], content: m.content }))
      .reverse();
  }

  private async findProfileByPhone(
    phoneE164: string,
  ): Promise<{ id: string; status: string; full_name: string | null } | null> {
    const variants = phoneLookupVariants(phoneE164);

    const { data, error } = await supabase
      .from('roommate_profiles')
      .select('id, status, full_name')
      .in('phone_number', variants)
      .order('updated_at', { ascending: false })
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) {
      throw new HttpError(500, `Failed to look up existing profile: ${error.message}`);
    }
    return (data as { id: string; status: string; full_name: string | null } | null) ?? null;
  }

  private async findAccountByPhone(phoneE164: string): Promise<RegisteredAccount | null> {
    const variants = phoneLookupVariants(phoneE164);
    const columns = 'id, full_name, role, whatsapp_verified';

    const byWhatsapp = await supabase
      .from('users')
      .select(columns)
      .in('whatsapp_number', variants)
      .eq('is_active', true)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (byWhatsapp.error) {
      throw new HttpError(500, `Failed to look up account: ${byWhatsapp.error.message}`);
    }
    if (byWhatsapp.data) return byWhatsapp.data as RegisteredAccount;

    const byPhone = await supabase
      .from('users')
      .select(columns)
      .in('phone', variants)
      .eq('is_active', true)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (byPhone.error) {
      throw new HttpError(500, `Failed to look up account: ${byPhone.error.message}`);
    }
    return (byPhone.data as RegisteredAccount | null) ?? null;
  }

  /**
   * Canned Sido reply for a paused/suspended profile that messages the bot.
   * States the current status and directs the user to the official support line
   * and email, in keeping with Sido's warm, helpful voice.
   */
  private buildPausedSuspendedReply(
    name: string,
    status: 'paused' | 'suspended',
  ): string {
    const greeting = `Hi ${name?.trim() || 'there'}, I'm Sido from FairNest Housing 👋 `;
    if (status === 'suspended') {
      return `${greeting}your roommate request is currently **suspended**. Please contact our support line **08034363218** or email **hello@fairnesthousing.com** so we can help resolve this.`;
    }
    return `${greeting}your roommate request is currently **paused** — you won't receive new matches while it's paused. You can resume anytime by contacting our support line **08034363218** or email **hello@fairnesthousing.com**.`;
  }

  /**
   * Notifies a profile owner (in Sido's voice) that an admin changed their
   * request status to paused, suspended, or active. Sends the matching
   * WhatsApp template when its flag is enabled, and always logs the message
   * into the Sido conversation thread so it is visible in the admin chat
   * viewer. Template delivery failures fall back to a plain-text message.
   */
  async notifyProfileStatusChange(
    input: StatusChangeProfileInput,
    status: 'paused' | 'suspended' | 'active',
  ): Promise<boolean> {
    const phoneE164 =
      normalizePhoneToE164(input.phone_number) ??
      normalizeAnyPhoneToE164(input.phone_number);
    if (!phoneE164) {
      console.warn('[sido] profile status notify skipped: invalid phone', input.phone_number);
      return false;
    }

    const firstName = input.full_name.trim().split(/\s+/)[0] || 'there';
    const locationState = [input.preferred_locations?.[0]?.trim(), input.state?.trim()]
      .filter(Boolean)
      .join(', ') || 'your area';
    const budget = this.budgetRangeLabel(
      Number(input.budget_min ?? 0),
      Number(input.budget_max ?? 0),
    );

    let templateName: string | null = null;
    let templateLang = 'en';
    let enabled = true;
    let message: string;

    if (status === 'suspended') {
      const reason = input.status_reason?.trim() || 'a review of your account';
      templateName = PROFILE_SUSPENDED_TEMPLATE_NAME;
      templateLang = PROFILE_SUSPENDED_TEMPLATE_LANG;
      enabled = PROFILE_SUSPENDED_TEMPLATE_ENABLED;
      message = `Hi ${firstName}! Your Roommates NG request has been suspended: ${reason}. Reply here if you'd like to discuss this with our team.`;
    } else if (status === 'paused') {
      templateName = PROFILE_PAUSED_TEMPLATE_NAME;
      templateLang = PROFILE_PAUSED_TEMPLATE_LANG;
      enabled = PROFILE_PAUSED_TEMPLATE_ENABLED;
      message = `Hi ${firstName}! Your Roommates NG request has been paused for ${locationState} (budget ${budget}). You won't be matched while paused. Reply here when you're ready to resume.`;
    } else {
      templateName = PROFILE_ACTIVATED_TEMPLATE_NAME;
      templateLang = PROFILE_ACTIVATED_TEMPLATE_LANG;
      enabled = PROFILE_ACTIVATED_TEMPLATE_ENABLED;
      message = `Hi ${firstName}! Good news — your Roommates NG request is active again for ${locationState} (budget ${budget}). You're back in the matching pool.`;
    }

    // Ensure a Sido conversation exists so the event surfaces in the viewer.
    await this.ensureConversation(phoneE164);

    if (enabled && templateName) {
      const bodyParams =
        status === 'suspended'
          ? [firstName, input.status_reason?.trim() || 'a review of your account']
          : status === 'paused'
            ? [firstName, locationState, budget]
            : [firstName];
      try {
        await whatsappService.sendTemplate({
          to: phoneE164,
          name: templateName,
          language: templateLang,
          bodyParams,
        });
      } catch (err) {
        console.error(`[sido] ${status} template failed, falling back to text:`, err);
        try {
          await whatsappService.sendText(phoneE164, message);
        } catch (e2) {
          console.error(`[sido] ${status} text fallback failed:`, e2);
        }
      }
    } else if (!enabled) {
      console.log(`[sido] ${status} template disabled; logging only`);
    }

    await this.logMessage(phoneE164, 'assistant', message);
    return true;
  }

  /**
   * Sends the Payment_confirmation template to a profile owner when an admin
   * marks their request as paid. The message (Sido's voice) confirms the
   * matching-fee payment and assures team follow-up.
   *
   * Param mapping:
   *   {{1}} = user's first name
   *   {{2}} = the matching fee amount in Naira
   *
   * Only fires when WHATSAPP_PAYMENT_CONFIRMATION_TEMPLATE_ENABLED. Falls back
   * to a plain-text mirror of the template copy on send failure, and always
   * logs the message into the Sido conversation thread.
   */
  async notifyPaymentConfirmation(
    input: StatusChangeProfileInput,
  ): Promise<boolean> {
    const phoneE164 =
      normalizePhoneToE164(input.phone_number) ??
      normalizeAnyPhoneToE164(input.phone_number);
    if (!phoneE164) {
      console.warn('[sido] payment confirmation skipped: invalid phone', input.phone_number);
      return false;
    }

    const firstName = input.full_name.trim().split(/\s+/)[0] || 'there';
    const amountLabel = naira(MATCH_PAYMENT_AMOUNT_NGN);

    const message = `Hi ${firstName}, it's still your guy Sido, I want to let you know that your payment of ${amountLabel} was successful! I have notified the team and they will reach out asap. Thank you for choosing FairNest Housing.`;

    // Ensure a Sido conversation exists so the event surfaces in the viewer.
    await this.ensureConversation(phoneE164);

    if (PAYMENT_CONFIRMATION_TEMPLATE_ENABLED) {
      try {
        await whatsappService.sendTemplate({
          to: phoneE164,
          name: PAYMENT_CONFIRMATION_TEMPLATE_NAME,
          language: PAYMENT_CONFIRMATION_TEMPLATE_LANG,
          bodyParams: [firstName, amountLabel],
        });
      } catch (err) {
        console.error('[sido] payment confirmation template failed, falling back to text:', err);
        try {
          await whatsappService.sendText(phoneE164, message);
        } catch (e2) {
          console.error('[sido] payment confirmation text fallback failed:', e2);
        }
      }
    } else {
      console.log('[sido] payment confirmation template disabled; logging only');
    }

    await this.logMessage(phoneE164, 'assistant', message);
    return true;
  }

  async notifyPaymentRefunded(
    input: StatusChangeProfileInput,
    reason?: string,
  ): Promise<boolean> {
    const phoneE164 =
      normalizePhoneToE164(input.phone_number) ??
      normalizeAnyPhoneToE164(input.phone_number);
    if (!phoneE164) {
      console.warn('[sido] payment refunded skipped: invalid phone', input.phone_number);
      return false;
    }

    const firstName = input.full_name.trim().split(/\s+/)[0] || 'there';
    const detail = reason?.trim();
    const message = `Hi ${firstName}, your payment has been refunded${detail ? `: ${detail}` : ''}. If you have any questions, reply here or contact our support line 08034363218.`;

    await this.ensureConversation(phoneE164);
    await this.logMessage(phoneE164, 'assistant', message);
    return true;
  }

  /**
   * Sends the profile_reactivated_notice template to a profile owner when an
   * admin reactivates their request. The message (Sido's voice) confirms the
   * profile is back in the matching queue.
   *
   * Param mapping:
   *   {{1}} = user's first name
   *
   * Only fires when WHATSAPP_PROFILE_REACTIVATED_TEMPLATE_ENABLED. Falls back to
   * a plain-text mirror of the template copy on send failure, and always logs
   * the message into the Sido conversation thread.
   */
  async notifyProfileReactivated(
    input: StatusChangeProfileInput,
  ): Promise<boolean> {
    const phoneE164 =
      normalizePhoneToE164(input.phone_number) ??
      normalizeAnyPhoneToE164(input.phone_number);
    if (!phoneE164) {
      console.warn('[sido] profile reactivated skipped: invalid phone', input.phone_number);
      return false;
    }

    const firstName = input.full_name.trim().split(/\s+/)[0] || 'there';

    const message = `Hi ${firstName}, your FairNest Housing profile is now active again! Your request is back in our matching queue, and you will start receiving updates for potential roommates and space recommendations immediately.`;

    // Ensure a Sido conversation exists so the event surfaces in the viewer.
    await this.ensureConversation(phoneE164);

    if (PROFILE_REACTIVATED_TEMPLATE_ENABLED) {
      try {
        await whatsappService.sendTemplate({
          to: phoneE164,
          name: PROFILE_REACTIVATED_TEMPLATE_NAME,
          language: PROFILE_REACTIVATED_TEMPLATE_LANG,
          bodyParams: [firstName],
        });
      } catch (err) {
        console.error('[sido] profile reactivated template failed, falling back to text:', err);
        try {
          await whatsappService.sendText(phoneE164, message);
        } catch (e2) {
          console.error('[sido] profile reactivated text fallback failed:', e2);
        }
      }
    } else {
      console.log('[sido] profile reactivated template disabled; logging only');
    }

    await this.logMessage(phoneE164, 'assistant', message);
    return true;
  }

  // ---------------------------------------------------------------
  // Admin: read-only exports for the Sido chat viewer
  // ---------------------------------------------------------------

  /**
   * Lists every Sido conversation (one per WhatsApp phone) with enough metadata
   * to render a chat-list UI. Message counts and the first/last timestamps are
   * derived from the visible turns only (user + assistant), and each
   * conversation is best-effort enriched with the seeker's profile name/state.
   *
   * Returns keyset-paginated results: pass the `nextCursor` from a previous
   * call back as `cursor` to fetch the following page. `nextCursor` is null
   * once the final page has been returned.
   */
  async listConversations(
    opts: { limit?: number; cursor?: string } = {},
  ): Promise<{
    items: Array<{
      phone: string;
      name: string | null;
      state: string | null;
      handedOff: boolean;
      messageCount: number;
      firstMessageAt: string | null;
      lastMessageAt: string | null;
    }>;
    nextCursor: string | null;
  }> {
    const limit = clamp(opts.limit ?? 50, 1, 200);
    const pageSize = limit + 1; // over-fetch one row to detect hasMore
    const decoded = decodeCursor<{ ts: string; phone: string }>(opts.cursor);

    let query = supabase
      .from('sido_conversations')
      .select('phone, handed_off, last_message_at, created_at')
      .order('last_message_at', { ascending: false })
      .order('phone', { ascending: false })
      .limit(pageSize);

    // Keyset: rows strictly "older" than the cursor in (last_message_at, phone).
    if (decoded?.ts && decoded?.phone) {
      query = query.or(
        `last_message_at.lt.${decoded.ts},and(last_message_at.eq.${decoded.ts},phone.lt.${decoded.phone})`,
      );
    }

    const { data: conversations, error: convError } = await query;

    if (convError) {
      throw new HttpError(500, `Failed to list conversations: ${convError.message}`);
    }

    let rows = (conversations ?? []) as Array<{
      phone: string;
      handed_off: boolean;
      last_message_at: string;
      created_at: string;
    }>;

    const hasMore = rows.length > limit;
    if (hasMore) rows = rows.slice(0, limit);

    if (rows.length === 0) {
      return { items: [], nextCursor: null };
    }

    // Aggregate visible-turn stats (user + assistant) for the listed phones in
    // a single query, then group in memory.
    const phones = rows.map((r) => r.phone);
    const { data: messages, error: msgError } = await supabase
      .from('sido_messages')
      .select('phone, role, created_at')
      .in('phone', phones)
      .in('role', ['user', 'assistant'])
      .order('created_at', { ascending: true });

    if (msgError) {
      throw new HttpError(500, `Failed to load conversation stats: ${msgError.message}`);
    }

    const stats = new Map<
      string,
      { messageCount: number; firstMessageAt: string | null; lastMessageAt: string | null }
    >();
    for (const m of messages ?? []) {
      const entry = stats.get(m.phone) ?? {
        messageCount: 0,
        firstMessageAt: null,
        lastMessageAt: null,
      };
      entry.messageCount += 1;
      entry.firstMessageAt = entry.firstMessageAt ?? m.created_at;
      entry.lastMessageAt = m.created_at;
      stats.set(m.phone, entry);
    }

    // Best-effort enrichment from roommate_profiles (name/state by phone).
    const allVariants = phones.flatMap((p) => phoneLookupVariants(p));
    const { data: profiles, error: profileError } = await supabase
      .from('roommate_profiles')
      .select('phone_number, full_name, state')
      .in('phone_number', allVariants);

    if (profileError) {
      throw new HttpError(500, `Failed to look up profiles: ${profileError.message}`);
    }

    const profileByPhone = new Map<string, { name: string; state: string | null }>();
    const variantToPhone = new Map<string, string>();
    for (const p of phones) {
      for (const v of phoneLookupVariants(p)) variantToPhone.set(v, p);
    }
    for (const profile of profiles ?? []) {
      const phone = variantToPhone.get(profile.phone_number);
      if (phone && !profileByPhone.has(phone)) {
        profileByPhone.set(phone, {
          name: profile.full_name,
          state: (profile.state as string | null) ?? null,
        });
      }
    }

    const items = rows.map((r) => {
      const stat = stats.get(r.phone);
      const profile = profileByPhone.get(r.phone);
      return {
        phone: r.phone,
        name: profile?.name ?? null,
        state: profile?.state ?? null,
        handedOff: r.handed_off,
        messageCount: stat?.messageCount ?? 0,
        firstMessageAt: stat?.firstMessageAt ?? r.created_at,
        lastMessageAt: stat?.lastMessageAt ?? r.last_message_at,
      };
    });

    const last = rows[rows.length - 1];
    const nextCursor = hasMore
      ? encodeCursor({ ts: last.last_message_at, phone: last.phone })
      : null;

    return { items, nextCursor };
  }

  /**
   * Returns the visible (user + assistant) messages for a single Sido
   * conversation, ready to render as a chat thread.
   *
   * Pagination is keyset-based on (created_at, id):
   *  - Without `cursor`: returns the newest `limit` messages (chronological
   *    order, oldest first) so the thread opens at the bottom.
   *  - With `cursor` (the `nextCursor` from a previous call): returns the page
   *    of messages *older* than that cursor, for scroll-up / infinite loading.
   * `nextCursor` is null once the oldest messages have been returned.
   */
  async getConversationMessages(
    phoneE164: string,
    opts: { limit?: number; cursor?: string } = {},
  ): Promise<{
    phone: string;
    name: string | null;
    state: string | null;
    handedOff: boolean;
    messages: Array<{ id: string; role: string; content: string; createdAt: string }>;
    nextCursor: string | null;
  }> {
    const limit = clamp(opts.limit ?? 50, 1, 1000);
    const pageSize = limit + 1; // over-fetch one row to detect hasMore
    const decoded = decodeCursor<{ ts: string; id: string }>(opts.cursor);

    const { data: conversation, error: convError } = await supabase
      .from('sido_conversations')
      .select('phone, handed_off')
      .eq('phone', phoneE164)
      .maybeSingle();

    if (convError) {
      throw new HttpError(500, `Failed to load conversation: ${convError.message}`);
    }
    if (!conversation) {
      throw new HttpError(404, 'No Sido conversation found for this phone number');
    }

    const baseQuery = () =>
      supabase
        .from('sido_messages')
        .select('id, role, content, created_at')
        .eq('phone', phoneE164)
        .in('role', ['user', 'assistant']);

    let fetched: Array<{ id: string; role: string; content: string; created_at: string }>;

    if (decoded?.ts && decoded?.id) {
      // Older-than-cursor page: strictly before (created_at, id), oldest first.
      const { data, error: msgError } = await baseQuery()
        .or(`created_at.lt.${decoded.ts},and(created_at.eq.${decoded.ts},id.lt.${decoded.id})`)
        .order('created_at', { ascending: true })
        .order('id', { ascending: true })
        .limit(pageSize);
      if (msgError) throw new HttpError(500, `Failed to load messages: ${msgError.message}`);
      fetched = (data ?? []) as typeof fetched;
    } else {
      // Newest page: take the tail, then reverse to chronological order.
      const { data, error: msgError } = await baseQuery()
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(pageSize);
      if (msgError) throw new HttpError(500, `Failed to load messages: ${msgError.message}`);
      fetched = ((data ?? []) as typeof fetched).reverse();
    }

    const hasMore = fetched.length > limit;
    if (hasMore) {
      const isNewestPage = !(decoded?.ts && decoded?.id);
      fetched = isNewestPage ? fetched.slice(1) : fetched.slice(0, limit);
    }

    const { data: profile, error: profileError } = await supabase
      .from('roommate_profiles')
      .select('full_name, state')
      .in('phone_number', phoneLookupVariants(phoneE164))
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (profileError) {
      throw new HttpError(500, `Failed to look up profile: ${profileError.message}`);
    }

    const messages = fetched.map((m) => ({
      id: m.id,
      role: m.role,
      content: m.content,
      createdAt: m.created_at,
    }));

    // nextCursor is the oldest returned message (the boundary for the next
    // older page). It is only set when there are actually more messages to
    // page through (hasMore).
    const oldest = fetched[0];
    const nextCursor =
      hasMore && messages.length > 0
        ? encodeCursor({ ts: oldest.created_at, id: oldest.id })
        : null;

    return {
      phone: phoneE164,
      name: (profile?.full_name as string | undefined) ?? null,
      state: (profile?.state as string | null) ?? null,
      handedOff: (conversation as { handed_off: boolean }).handed_off,
      messages,
      nextCursor,
    };
  }
}

/** Clamps a number between min and max, ignoring non-finite values. */
function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return max;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

/** Encodes a cursor payload into an opaque, URL-safe base64 string. */
function encodeCursor(value: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

/** Decodes an opaque cursor string back into its payload, or null if invalid. */
function decodeCursor<T = Record<string, unknown>>(cursor?: string | null): T | null {
  if (!cursor) return null;
  try {
    return JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as T;
  } catch {
    return null;
  }
}

export const sidoBotService = new SidoBotService();