import { Request, Response } from 'express';
import { HttpError } from '../middleware/errorHandler.js';
import { supabase } from '../config/supabase.js';
import { whatsappService } from '../services/whatsapp.service.js';
import { whatsappLifecycleService } from '../services/whatsappLifecycle.service.js';
import {
  MATCH_CONNECT_PAYLOAD,
  MATCH_DECLINE_PAYLOAD,
  MONTHLY_PROCEED_PAYLOAD,
  MONTHLY_DECLINE_PAYLOAD,
  CO_RENTING_HUB_PAYLOAD_PREFIX,
  FAIRNEST_RENT_PROCEED_PAYLOAD,
  FAIRNEST_RENT_DECLINE_PAYLOAD,
  type TriggerMatchInput,
} from '../services/whatsappLifecycle.service.js';
import { sidoBotService } from '../services/sidoBot.service.js';
import { coRentingConnectionService } from '../services/coRentingConnection.service.js';
import { normalizePhoneToE164, normalizeAnyPhoneToE164 } from '../utils/normalizePhone.js';

const REGISTRATION_PREFILLED_TEXT =
  "Hi, I'd like to register for a roommate match.";

/**
 * GET /registration-link — public: returns the wa.me deep link the website
 * uses to send users into the Roommates NG WhatsApp chat to start
 * registration. Any message they send triggers the registration Flow.
 */
export async function getRegistrationLink(_req: Request, res: Response) {
  const businessPhone = (process.env.WHATSAPP_BUSINESS_PHONE_NUMBER ?? '').replace(/\D/g, '');
  if (businessPhone.length < 8) {
    throw new HttpError(500, 'WHATSAPP_BUSINESS_PHONE_NUMBER is not configured');
  }

  res.status(200).json({
    success: true,
    data: {
      url: `https://wa.me/${businessPhone}?text=${encodeURIComponent(REGISTRATION_PREFILLED_TEXT)}`,
    },
  });
}

/**
 * GET /webhook — Meta's webhook verification handshake. Echoes hub.challenge
 * only when the hub.verify_token matches our configured token.
 */
export function whatsappWebhookGet(req: Request, res: Response) {
  const mode = req.query['hub.mode'];
  const verifyToken = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && verifyToken === process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN) {
    res.status(200).send(challenge ?? 'ok');
    return;
  }

  res.status(403).json({ success: false, message: 'Forbidden' });
}

/**
 * POST /webhook — inbound events from Meta. Verifies the HMAC signature, then
 * dispatches Flow form submissions (nfm_reply) to the lifecycle engine:
 *   - flow == registration  -> 4-screen registration form
 *   - proceed_decision      -> onboarding response
 *   - accept_match          -> match decision
 */
export async function whatsappWebhookPost(req: Request, res: Response) {
  const rawBody = (res.locals.rawBody as string | undefined) ?? '';
  const signature = req.headers['x-hub-signature-256'] as string | undefined;

  const validSignature = whatsappService.verifyWebhookSignature(rawBody, signature);
  console.log('[whatsapp] webhook received', {
    validSignature,
    hasSignature: Boolean(signature),
  });

  if (!validSignature) {
    console.warn('[whatsapp] webhook signature rejected');
    res.status(401).json({ success: false, message: 'Invalid webhook signature' });
    return;
  }

  const payload = rawBody ? JSON.parse(rawBody) : {};
  const changes = payload?.entry?.[0]?.changes ?? [];

  for (const change of changes) {
    const messages = change?.value?.messages ?? [];
    const contacts = change?.value?.contacts ?? [];
    const contactName = (contacts?.[0]?.profile?.name as string | undefined) ?? 'Friend';

    for (const message of messages) {
      const from = String(message.from ?? '');

      // Plain-text inbound message. A text message opens (or stays inside) the
      // 24-hour customer service window, so we may reply with free-form content.
      if (message?.type === 'text') {
        // Accept any international number so foreign/test users still reach
        // Sido; Nigerian numbers keep their strict +234 form.
        const phoneE164 = normalizeAnyPhoneToE164(from);
        if (!phoneE164) {
          console.warn('[whatsapp] ignored text message without a valid sender phone');
          continue;
        }

        // Dedup + audit inbound delivery via whatsapp_messages (wam_id PK). If the
        // row already exists Meta re-delivered this message, so skip it.
        const messageId = String(message.id ?? '');
        if (messageId) {
          const { data: inserted, error: logError } = await supabase
            .from('whatsapp_messages')
            .upsert(
              {
                wam_id: messageId,
                phone: phoneE164,
                direction: 'inbound',
                message_type: message.type,
                payload: { text: message.text?.body ?? '', profile_name: contactName },
              },
              { onConflict: 'wam_id', ignoreDuplicates: true },
            )
            .select('wam_id');

          if (logError) {
            console.error('[whatsapp] failed to log inbound message:', logError.message);
          } else if (!inserted || inserted.length === 0) {
            console.log(`[whatsapp] duplicate delivery skipped: ${messageId}`);
            continue;
          }
        }

        const text = String(message.text?.body ?? '');

        const isConnectionTrigger = Boolean(
          coRentingConnectionService.matchConnectionTrigger(text),
        );
        if (isConnectionTrigger && sidoBotService.enabled) {
          try {
            await sidoBotService.recordInboundCommand(phoneE164, text);
          } catch (err) {
            console.error('[whatsapp] failed to log co-renting command to sido history:', err);
          }
        }

        if (await coRentingConnectionService.handleInboundTrigger(phoneE164, contactName, text)) {
          continue;
        }

        // Sido (AI assistant) takes over conversational replies whenever it is
        // configured. Process in the background so Meta's webhook ACKs instantly.
        if (sidoBotService.enabled) {
          console.log(`[whatsapp] text from ${phoneE164} -> sido bot`);
          void sidoBotService
            .handleInboundText(phoneE164, contactName, text, undefined, {
              skipUserLog: isConnectionTrigger,
            })
            .catch((err) => console.error('[whatsapp] sido bot failed:', err));
          continue;
        }

        // Fallback (bot disabled or key missing): legacy greeting/dedup path.
        try {
          const action = await whatsappLifecycleService.autoSendRegistrationFlow(
            phoneE164,
            contactName,
          );
          console.log(`[whatsapp] text from ${phoneE164} -> ${action}`);

          if (action === 'already_registered') {
            await whatsappService.sendText(
              phoneE164,
              "You're all set with Roommates NG — your profile is already active. We'll ping you here on WhatsApp when we find a compatible roommate.",
            );
          } else if (action === 'recently_sent') {
            await whatsappService.sendText(
              phoneE164,
              "I just sent you the registration form — please fill it in 😊",
            );
          }
        } catch (err) {
          console.error('[whatsapp] auto registration flow failed:', err);
        }
        continue;
      }

      // Template quick-reply button press (welcome_to_roommate_ng):
      // confirm/decline the roommate request, then hand the next reply to Sido.
      if (message?.type === 'button') {
        const phoneE164 = normalizeAnyPhoneToE164(from);
        if (!phoneE164) {
          console.warn('[whatsapp] ignored button message without a valid sender phone');
          continue;
        }

        const buttonText = String(message.button?.text ?? '');
        const payload = String(message.button?.payload ?? '');

        const messageId = String(message.id ?? '');
        if (messageId) {
          const { data: inserted, error: logError } = await supabase
            .from('whatsapp_messages')
            .upsert(
              {
                wam_id: messageId,
                phone: phoneE164,
                direction: 'inbound',
                message_type: 'button',
                payload: { text: buttonText, payload },
              },
              { onConflict: 'wam_id', ignoreDuplicates: true },
            )
            .select('wam_id');

          if (logError) {
            console.error('[whatsapp] failed to log inbound button message:', logError.message);
          } else if (!inserted || inserted.length === 0) {
            console.log(`[whatsapp] duplicate button delivery skipped: ${messageId}`);
            continue;
          }
        }

        try {
          // Match alert buttons (new_match_alert): connect/decline decide the
          // two-user confirmation + fee flow (fixed deterministic replies).
          if (payload === MATCH_CONNECT_PAYLOAD || payload === MATCH_DECLINE_PAYLOAD) {
            const result = await whatsappLifecycleService.handleMatchButtonReply(
              phoneE164,
              buttonText,
              payload,
            );
            console.log(`[whatsapp] match button from ${phoneE164} ->`, result);
          } else if (
            payload === MONTHLY_PROCEED_PAYLOAD ||
            payload === MONTHLY_DECLINE_PAYLOAD
          ) {
            // Monthly space-available buttons: proceed -> fee link, decline -> clear notified.
            const result = await whatsappLifecycleService.handleMonthlySpaceButtonReply(
              phoneE164,
              buttonText,
              payload,
            );
            console.log(`[whatsapp] monthly button from ${phoneE164} ->`, result);
          } else if (
            payload === FAIRNEST_RENT_PROCEED_PAYLOAD ||
            payload === FAIRNEST_RENT_DECLINE_PAYLOAD
          ) {
            // welcome_rentals buttons: Continue -> activation + Sido sends the
            // registration-fee next step; Decline -> mark rental profile inactive.
            const result = await whatsappLifecycleService.handleFairnestRentWelcomeButtonReply(
              phoneE164,
              buttonText,
              payload,
            );
            console.log(`[whatsapp] fairnest rent welcome button from ${phoneE164} ->`, result);

            if (sidoBotService.enabled && result?.handled) {
              const context =
                result.outcome === 'confirmed'
                  ? "The user just tapped 'Continue' on the welcome_rentals template. They are a FairNest rental-service user and their profile is now active. This was the FIRST step — the REQUIRED NEXT STEP for their activation to take place is to pay the one-time Property rental service registration fee of ₦30,000 (a 40% discount off the standard ₦50,000 registration fee). Explain clearly and warmly that paying this fee is the next step needed for their activation to be completed, then call the request_payment_link tool with type 'rental_registration_fee' to send the payment link."
                  : result.outcome === 'declined'
                    ? "The user just tapped 'Decline' on the welcome_rentals template. Their rental-service profile was marked inactive so they will not be matched or contacted. Acknowledge politely and let them know they can start again anytime."
                    : undefined;

              if (context) {
                void sidoBotService
                  .handleInboundText(phoneE164, contactName, buttonText, context)
                  .catch((err) =>
                    console.error('[whatsapp] sido bot failed after rent welcome button:', err),
                  );
              }
            }
          } else if (payload.startsWith('CORENT_')) {
            if (sidoBotService.enabled) {
              const choiceLabel =
                buttonText ||
                (payload.startsWith('CORENT_PROCEED_')
                  ? 'Yes, proceed'
                  : payload.startsWith('CORENT_DECLINE_')
                    ? 'No, decline'
                    : payload.startsWith('CORENT_ACCEPT_')
                      ? 'Yes, I accept'
                      : 'No, I decline');
              try {
                await sidoBotService.recordInboundCommand(phoneE164, choiceLabel);
              } catch (err) {
                console.error('[whatsapp] failed to log co-renting button to sido history:', err);
              }
            }
            const handled = await coRentingConnectionService.handleButtonReply(
              phoneE164,
              payload,
            );
            console.log(`[whatsapp] co-renting connection button from ${phoneE164} ->`, handled);
          } else if (payload.startsWith(CO_RENTING_HUB_PAYLOAD_PREFIX)) {
            // Co-renting hub nudge button: deliver the real hub link as a CTA.
            const result = await whatsappLifecycleService.handleCoRentingHubButtonReply(
              phoneE164,
              payload,
            );
            console.log(`[whatsapp] co-renting hub button from ${phoneE164} ->`, result);
          } else {
            // Welcome template buttons (welcome_to_roommate_ng): confirm/decline.
            const result = await whatsappLifecycleService.handleWelcomeButtonReply(
              phoneE164,
              buttonText,
              payload,
            );
            console.log(`[whatsapp] button from ${phoneE164} ->`, result);

            if (sidoBotService.enabled && result?.handled) {
              const context =
                result.outcome === 'confirmed'
                  ? "The user just tapped the 'Yes, start matching' button on the welcome_to_roommate_ng template. Their Roommates NG profile is confirmed, active and now in the matching queue. Reply warmly to confirm this and explain what happens next."
                  : result.outcome === 'declined'
                    ? "The user just tapped the 'No, I didn't request this' button on the welcome_to_roommate_ng template. Their profile was marked inactive so it will not be matched. Acknowledge politely, ask if someone else may have used their number, and let them know they can register again anytime."
                    : undefined;

              void sidoBotService
                .handleInboundText(phoneE164, contactName, buttonText, context)
                .catch((err) => console.error('[whatsapp] sido bot failed after button:', err));
            }
          }
        } catch (err) {
          console.error('[whatsapp] button handling failed:', err);
        }
        continue;
      }

      if (message?.type === 'interactive' && message?.interactive?.type === 'button_reply') {
        const phoneE164 = normalizeAnyPhoneToE164(from);
        if (!phoneE164) {
          console.warn('[whatsapp] ignored interactive button without a valid sender phone');
          continue;
        }

        const buttonLabel = String(message.interactive.button_reply?.title ?? '');
        const payload = String(message.interactive.button_reply?.id ?? '');
        const messageId = String(message.id ?? '');
        if (messageId) {
          const { data: inserted, error: logError } = await supabase
            .from('whatsapp_messages')
            .upsert(
              {
                wam_id: messageId,
                phone: phoneE164,
                direction: 'inbound',
                message_type: 'button_reply',
                payload: { title: buttonLabel, id: payload },
              },
              { onConflict: 'wam_id', ignoreDuplicates: true },
            )
            .select('wam_id');

          if (logError) {
            console.error('[whatsapp] failed to log interactive button:', logError.message);
          } else if (!inserted || inserted.length === 0) {
            console.log(`[whatsapp] duplicate interactive button skipped: ${messageId}`);
            continue;
          }
        }

        if (payload.startsWith('CORENT_')) {
          if (sidoBotService.enabled) {
            try {
              await sidoBotService.recordInboundCommand(phoneE164, buttonLabel || payload);
            } catch (err) {
              console.error('[whatsapp] failed to log co-renting button to sido history:', err);
            }
          }
          try {
            const handled = await coRentingConnectionService.handleButtonReply(phoneE164, payload);
            console.log(`[whatsapp] co-renting interactive button from ${phoneE164} ->`, handled);
          } catch (err) {
            console.error('[whatsapp] co-renting interactive button failed:', err);
          }
        }
        continue;
      }

      const nfmReply =
        message?.type === 'interactive' &&
        message?.interactive?.type === 'nfm_reply' &&
        message?.interactive?.nfm_reply?.name === 'flow'
          ? message.interactive.nfm_reply
          : null;

      if (!nfmReply || typeof nfmReply.response_json !== 'string') continue;

      let responseJson: Record<string, unknown>;
      try {
        responseJson = JSON.parse(nfmReply.response_json);
      } catch {
        console.warn('[whatsapp] unparseable nfm_reply response_json');
        continue;
      }

      try {
        if (responseJson.flow === 'registration') {
          await whatsappLifecycleService.handleRegistrationResponse(
            String(message.from ?? ''),
            responseJson,
          );
        } else if (typeof responseJson.proceed_decision === 'string') {
          await whatsappLifecycleService.handleOnboardingResponse(
            String(message.from ?? ''),
            responseJson,
          );
        } else if (
          typeof responseJson.accept_match === 'string' &&
          typeof responseJson.flow_token === 'string'
        ) {
          await whatsappLifecycleService.handleMatchDecision(
            responseJson.flow_token,
            responseJson,
          );
        } else {
          console.warn('[whatsapp] unrecognized flow submission keys:', Object.keys(responseJson));
        }
      } catch (err) {
        // Always ACK the webhook; failures are logged and can be retried.
        console.error('[whatsapp] flow handling failed:', err);
      }
    }
  }

  res.status(200).json({ success: true });
}

/**
 * POST /trigger-onboarding — internal trigger that sends the onboarding Flow
 * inviting a user to confirm their search.
 */
export async function triggerOnboarding(req: Request, res: Response) {
  const { phone, name } = req.body as { phone: string; name: string };
  const result = await whatsappLifecycleService.triggerOnboarding({ phone, name });
  res.status(201).json({
    success: true,
    message: 'Onboarding flow sent successfully',
    data: result,
  });
}

/**
 * POST /trigger-co-renting-nudge — admin trigger that sends the co-renting hub
 * nudge template with the supplied name; its quick-reply button carries the
 * URL, which is delivered as a CTA button when the user taps it.
 */
export async function triggerCoRentingHubNudge(req: Request, res: Response) {
  const { phone, name, url } = req.body as { phone: string; name: string; url: string };
  const result = await whatsappLifecycleService.sendCoRentingHubNudge({ phone, name, url });
  res.status(201).json({
    success: true,
    message: 'Co-renting hub nudge sent successfully',
    data: result,
  });
}

/**
 * POST /trigger-registration — internal trigger that sends the 4-screen
 * registration Flow so the user can build their full roommate profile.
 */
export async function triggerRegistration(req: Request, res: Response) {
  const { phone, name } = req.body as { phone: string; name: string };
  const result = await whatsappLifecycleService.triggerRegistration({ phone, name });
  res.status(201).json({
    success: true,
    message: 'Registration flow sent successfully',
    data: result,
  });
}

/**
 * POST /trigger-match — internal trigger that sends the match decision Flow
 * presenting non-PII candidate details to the user.
 */
export async function triggerMatch(req: Request, res: Response) {
  const input = req.body as TriggerMatchInput;
  const result = await whatsappLifecycleService.triggerMatch(input);
  res.status(201).json({
    success: true,
    message: 'Match flow sent successfully',
    data: result,
  });
}

/**
 * POST /bot/resume — admin. Re-enables Sido for a conversation after a human
 * agent has finished replying to the user from the business number.
 */
export async function resumeBot(req: Request, res: Response) {
  const { phone } = req.body as { phone: string };
  const phoneE164 = normalizePhoneToE164(phone) ?? normalizeAnyPhoneToE164(phone);
  if (!phoneE164) {
    throw new HttpError(400, 'A valid Nigerian or UK phone number is required');
  }

  await sidoBotService.resumeConversation(phoneE164);
  res.status(200).json({
    success: true,
    message: 'Bot resumed for this conversation',
  });
}

/**
 * GET /bot/conversations — admin. Lists Sido <-> user handovers so agents can
 * follow up on chats flagged for human assistance.
 */
export async function listBotConversations(req: Request, res: Response) {
  const { status } = req.query as { status?: string };

  let query = supabase
    .from('sido_human_handovers')
    .select('id, phone, summary, status, created_at, resolved_at')
    .order('created_at', { ascending: false })
    .limit(100);

  if (status === 'open' || status === 'resolved') {
    query = query.eq('status', status);
  }

  const { data, error } = await query;

  if (error) {
    throw new HttpError(500, `Failed to list handovers: ${error.message}`);
  }

  res.status(200).json({ success: true, data: data ?? [] });
}

/**
 * GET /bot/chats — admin. Lists every Sido <-> roommate-seeker conversation
 * with metadata (name/state when known, message count, first/last activity)
 * so the admin frontend can render a chat-list view.
 */
export async function listSidoChats(req: Request, res: Response) {
  const query = req.query as { limit?: string; cursor?: string };
  const limit = query.limit ? Number(query.limit) : undefined;

  const data = await sidoBotService.listConversations({
    limit: Number.isFinite(limit) ? limit : undefined,
    cursor: query.cursor || undefined,
  });

  res.status(200).json({ success: true, data });
}

/**
 * GET /bot/chats/:phone/messages — admin. Returns the visible (user +
 * assistant) messages for a single Sido conversation in chronological order,
 * ready to render as a chat thread in the frontend.
 */
export async function getSidoChatMessages(req: Request, res: Response) {
  const rawPhone = String(req.params.phone ?? '');
  const phoneE164 = normalizeAnyPhoneToE164(rawPhone);
  if (!phoneE164) {
    throw new HttpError(400, 'A valid phone number is required');
  }

  const query = req.query as { limit?: string; cursor?: string };
  const limit = query.limit ? Number(query.limit) : undefined;

  const data = await sidoBotService.getConversationMessages(phoneE164, {
    limit: Number.isFinite(limit) ? limit : undefined,
    cursor: query.cursor || undefined,
  });

  res.status(200).json({ success: true, data });
}
