import 'dotenv/config';
import { createHmac } from 'node:crypto';
import { HttpError } from '../middleware/errorHandler.js';
import { supabase } from '../config/supabase.js';

const GRAPH_VERSION = process.env.WHATSAPP_API_VERSION ?? 'v21.0';
const GRAPH_BASE_URL = `https://graph.facebook.com/${GRAPH_VERSION}`;

function accessToken(): string {
  const token = process.env.WHATSAPP_ACCESS_TOKEN;
  if (!token) {
    throw new HttpError(500, 'WHATSAPP_ACCESS_TOKEN is not configured');
  }
  return token;
}

function phoneNumberId(): string {
  const id = process.env.WHATSAPP_PHONE_NUMBER_ID;
  if (!id) {
    throw new HttpError(500, 'WHATSAPP_PHONE_NUMBER_ID is not configured');
  }
  return id;
}

interface SendFlowMessageInput {
  to: string;
  flowId: string;
  cta: string;
  body: string;
  header?: string;
  flowToken: string;
  initialData?: Record<string, unknown>;
  screen?: string;
}

interface SendCtaUrlInput {
  to: string;
  displayText: string;
  url: string;
  body: string;
  header?: string;
}

interface SendReplyButtonsInput {
  to: string;
  body: string;
  buttons: Array<{ id: string; title: string }>;
}

interface SendTemplateInput {
  to: string;
  name: string;
  language: string;
  bodyParams?: string[];
  /** Optional reply-button payloads (one per template quick-reply button).
   * The payload strings are echoed back in the inbound button webhook,
   * e.g. message.button.payload, when the user taps a button. */
  buttonPayloads?: string[];
  /** Optional URL-button suffixes (one per template URL button, keyed by the
   * button's index). Fills the {{1}} placeholder in each URL button's link;
   * required whenever a template contains a URL button with a placeholder. */
  urlButtons?: Array<{ index: number; url: string }>;
}

/**
 * Thin client for the Meta WhatsApp Business Cloud API. Handles text
 * messages, interactive Flow messages and CTA URL buttons, and verifies
 * webhook signatures. Every outbound message is recorded in
 * whatsapp_messages for audit + dedup.
 */
export class WhatsAppService {
  /** Sends a plain text message. */
  async sendText(to: string, body: string) {
    const message: Record<string, unknown> = {
      recipient_type: 'individual',
      messaging_product: 'whatsapp',
      to,
      type: 'text',
      text: { preview_url: true, body },
    };
    return this.postMessage(to, message);
  }

  /**
   * Sends an interactive "flow" message (the newer WhatsApp Flows design).
   * The flow_token round-trips back in the nfm_reply response_json so inbound
   * submissions can be attributed to a match/user.
   */
  async sendFlowMessage(input: SendFlowMessageInput) {
    const message: Record<string, unknown> = {
      recipient_type: 'individual',
      messaging_product: 'whatsapp',
      to: input.to,
      type: 'interactive',
      interactive: {
        type: 'flow',
        header: { type: 'text', text: input.header ?? input.cta },
        body: { text: input.body },
        action: {
          name: 'flow',
          parameters: {
            mode: "draft",
            flow_message_version: '3',
            flow_id: input.flowId,
            flow_token: input.flowToken,
            flow_cta: input.cta,
            flow_action: 'navigate',
            flow_action_payload: {
              screen: input.screen ?? 'FIRST_ENTRY_SCREEN',
              data: JSON.stringify(input.initialData ?? {}),
            },
          },
        },
      },
    };
    const { wamId } = await this.postMessage(input.to, message);
    return { wamId };
  }

  /**
   * Sends an interactive CTA URL button (tap-to-open) — used to deliver the
   * Paystack payment link after a user accepts a match.
   */
  async sendCtaUrlButton(input: SendCtaUrlInput) {
    if ([...input.displayText].length > 20) {
      throw new HttpError(400, `WhatsApp CTA label exceeds 20 characters: ${input.displayText}`);
    }
    if (input.header && [...input.header].length > 60) {
      throw new HttpError(400, `WhatsApp CTA header exceeds 60 characters: ${input.header}`);
    }

    const message: Record<string, unknown> = {
      recipient_type: 'individual',
      messaging_product: 'whatsapp',
      to: input.to,
      type: 'interactive',
      interactive: {
        type: 'cta_url',
        ...(input.header ? { header: { type: 'text', text: input.header } } : {}),
        body: { text: input.body },
        action: {
          name: 'cta_url',
          parameters: {
            display_text: input.displayText,
            url: input.url,
          },
        },
      },
    };
    const { wamId } = await this.postMessage(input.to, message);
    return { wamId };
  }

  async sendReplyButtons(input: SendReplyButtonsInput) {
    if (input.buttons.length < 1 || input.buttons.length > 3) {
      throw new HttpError(400, 'WhatsApp reply buttons must be between 1 and 3');
    }
    for (const button of input.buttons) {
      if ([...button.title].length > 20) {
        throw new HttpError(400, `WhatsApp reply button title exceeds 20 characters: ${button.title}`);
      }
    }

    const message: Record<string, unknown> = {
      recipient_type: 'individual',
      messaging_product: 'whatsapp',
      to: input.to,
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: input.body },
        action: {
          buttons: input.buttons.map((button) => ({
            type: 'reply',
            reply: { id: button.id, title: button.title },
          })),
        },
      },
    };
    const { wamId } = await this.postMessage(input.to, message);
    return { wamId };
  }

  /**
   * Sends an approved message template (used as the registration greeting
   * until the interactive Flow is published). Body params fill the template's
   * {{N}} placeholders; no buttons/URLs are attached.
   */
  async sendTemplate(input: SendTemplateInput) {
    const message: Record<string, unknown> = {
      messaging_product: 'whatsapp',
      to: input.to,
      type: 'template',
      template: {
        name: input.name,
        language: { code: input.language },
      },
    };

    const components: Record<string, unknown>[] = [];

    if (input.bodyParams?.length) {
      components.push({
        type: 'body',
        parameters: input.bodyParams.map((p) => ({ type: 'text', text: p })),
      });
    }

    if (input.buttonPayloads?.length) {
      input.buttonPayloads.forEach((payload, index) => {
        components.push({
          type: 'button',
          sub_type: 'quick_reply',
          index: String(index),
          parameters: [{ type: 'payload', payload }],
        });
      });
    }

    if (input.urlButtons?.length) {
      input.urlButtons.forEach(({ index, url }) => {
        components.push({
          type: 'button',
          sub_type: 'url',
          index,
          parameters: [{ type: 'text', text: url }],
        });
      });
    }

    if (components.length) {
      (message.template as Record<string, unknown>).components = components;
    }

    const { wamId } = await this.postMessage(input.to, message);
    return { wamId };
  }

  /**
   * Verifies the X-Hub-Signature-256 header against the raw body using the
   * Meta app secret (HMAC-SHA256, sha256=... format).
   */
  verifyWebhookSignature(rawBody: string, signature: string | undefined): boolean {
    const appSecret = process.env.WHATSAPP_APP_SECRET;
    if (!appSecret || !signature) return false;

    const expected = 'sha256=' + createHmac('sha256', appSecret).update(rawBody).digest('hex');
    return expected === signature;
  }

  private async postMessage(to: string, message: Record<string, unknown>) {
    const res = await fetch(`${GRAPH_BASE_URL}/${phoneNumberId()}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(message),
    });

    const body = (await res.json().catch(() => ({}))) as {
      messages?: Array<{ id?: string }>;
      error?: {
        message?: string;
        code?: number;
        error_subcode?: number;
        fbtrace_id?: string;
        error_data?: { details?: string };
      };
    };

    if (!res.ok) {
      const { code, error_subcode, message, fbtrace_id, error_data } = body.error ?? {};
      const detail = error_data?.details ? ` | details: ${error_data.details}` : '';
      throw new HttpError(
        502,
        `WhatsApp send failed (HTTP ${res.status}${code ? ` code=${code}` : ''}${error_subcode ? ` subcode=${error_subcode}` : ''}): ${message ?? 'unknown error'}${detail}` +
          (fbtrace_id ? ` [fbtrace: ${fbtrace_id}]` : ''),
      );
    }

    const wamId = body.messages?.[0]?.id ?? null;

    await this.logOutbound(to, wamId, String(message.type ?? 'unknown'), message);

    return { wamId };
  }

  private async logOutbound(
    phone: string | null,
    wamId: string | null,
    messageType: string,
    payload: Record<string, unknown>,
  ) {
    const { error } = await supabase.from('whatsapp_messages').insert({
      wam_id: wamId,
      phone,
      direction: 'outbound',
      message_type: messageType,
      payload,
    });
    if (error) {
      console.error('[whatsapp] failed to log outbound message:', error.message);
    }
  }
}

export const whatsappService = new WhatsAppService();
