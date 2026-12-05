import Stripe from "stripe";

import { env } from "../config/env.js";

let stripeClient: Stripe | null = null;

/**
 * Returns a configured Stripe client (Test mode only).
 * - Does not log or expose secrets.
 * - Does not initialize during import; call only when handling payment requests.
 */
export function getStripeClient(): Stripe {
    const secretKey = env.STRIPE_SECRET_KEY?.trim();

    if (!secretKey) {
        throw new Error("Stripe is not configured. Set STRIPE_SECRET_KEY in the server environment.");
    }

    if (!secretKey.startsWith("sk_test_")) {
        throw new Error("Stripe Test Mode is required. Use a secret key that starts with sk_test_.");
    }

    if (!stripeClient) {
        stripeClient = new Stripe(secretKey, {
            typescript: true,
        });
    }

    return stripeClient;
}
