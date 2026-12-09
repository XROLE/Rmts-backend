import { supabase } from '../config/supabase.js';
import { normalizeAnyPhoneToE164, phoneLookupVariants } from '../utils/normalizePhone.js';

const MATCHING_FEE_PURPOSES = ['corenting_matching_fee', 'standalone_service_fee'];

export interface PaymentEntitlement {
  paid: boolean;
  reference: string | null;
  paidAt: string | null;
  source: 'credits' | 'transaction' | 'profile' | null;
}

export interface EntitlementLookup {
  userId?: string | null;
  profileId?: string | null;
  phones?: Array<string | null | undefined>;
}

function phoneVariants(phones: Array<string | null | undefined>): string[] {
  const variants: string[] = [];
  for (const phone of phones) {
    if (!phone) continue;
    const normalized = normalizeAnyPhoneToE164(phone) ?? phone;
    variants.push(...phoneLookupVariants(normalized));
  }
  return [...new Set(variants)];
}

class PaymentEntitlementService {
  /**
   * Single source of truth for "has this person paid the ₦2,750 matching fee".
   * The co-renting flow and the standalone service-fee flow both charge the
   * same amount, so either a successful transaction or a paid profile counts.
   */
  async find(lookup: EntitlementLookup): Promise<PaymentEntitlement> {
    const notPaid: PaymentEntitlement = {
      paid: false,
      reference: null,
      paidAt: null,
      source: null,
    };

    if (lookup.userId) {
      const { data } = await supabase
        .from('co_renting_match_credits')
        .select('paid_at, payment_reference')
        .eq('user_id', lookup.userId)
        .maybeSingle();
      if (data?.paid_at) {
        return {
          paid: true,
          reference: data.payment_reference ?? null,
          paidAt: data.paid_at,
          source: 'credits',
        };
      }
    }

    const variants = phoneVariants(lookup.phones ?? []);
    if (variants.length > 0) {
      const { data } = await supabase
        .from('transactions')
        .select('reference, paid_at, created_at')
        .in('user_phone', variants)
        .eq('status', 'SUCCESS')
        .in('purpose', MATCHING_FEE_PURPOSES)
        .order('created_at', { ascending: false })
        .limit(1);
      const txn = data?.[0];
      if (txn) {
        return {
          paid: true,
          reference: txn.reference as string,
          paidAt: (txn.paid_at ?? txn.created_at) as string | null,
          source: 'transaction',
        };
      }
    }

    if (lookup.profileId) {
      const { data } = await supabase
        .from('roommate_profiles')
        .select('payment_updated_at')
        .eq('id', lookup.profileId)
        .eq('payment_status', 'paid')
        .limit(1);
      if (data?.[0]) {
        return {
          paid: true,
          reference: null,
          paidAt: (data[0].payment_updated_at as string | null) ?? null,
          source: 'profile',
        };
      }
    } else if (variants.length > 0) {
      const { data } = await supabase
        .from('roommate_profiles')
        .select('payment_updated_at')
        .in('phone_number', variants)
        .eq('payment_status', 'paid')
        .limit(1);
      if (data?.[0]) {
        return {
          paid: true,
          reference: null,
          paidAt: (data[0].payment_updated_at as string | null) ?? null,
          source: 'profile',
        };
      }
    }

    return notPaid;
  }
}

export const paymentEntitlementService = new PaymentEntitlementService();
