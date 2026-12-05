import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";

import { env } from "../config/env.js";

const jwksUrl = new URL("/api/auth/jwks", env.BETTER_AUTH_URL);
const jwks = createRemoteJWKSet(jwksUrl);

// BetterAuth JWT plugin default (and this project's configured) signing algorithm.
const EXPECTED_JWT_ALGORITHMS = ["EdDSA"] as const;
const ALLOWED_ROLES = new Set(["student", "tutor", "admin"]);
const ALLOWED_PLANS = new Set(["free", "pro"]);

export interface VerifiedAuthTokenPayload extends JWTPayload {
    sub: string;
    email?: string;
    name?: string;
    role?: "student" | "tutor" | "admin";
    plan?: "free" | "pro";
    tokenVersion?: number;
}

/**
 * Verifies a BetterAuth-issued JWT using the backend's trusted JWKS endpoint.
 *
 * Security notes:
 * - Verifies signature via JWKS (asymmetric).
 * - Explicitly enforces expected signing algorithm(s) (rejects HS256/legacy tokens).
 * - Validates issuer and audience against trusted backend config.
 * - Validates exp/nbf/etc through jose jwtVerify.
 * - Rejects missing/invalid required claims.
 * - Never logs token contents.
 */
export async function verifyAuthJwt(token: string): Promise<VerifiedAuthTokenPayload> {
    if (typeof token !== "string" || token.trim().length === 0) {
        throw new Error("Authentication token is required.");
    }

    try {
        const { payload } = await jwtVerify(token, jwks, {
            algorithms: [...EXPECTED_JWT_ALGORITHMS],
            issuer: env.BETTER_AUTH_URL,
            audience: env.BETTER_AUTH_URL,
        });

        if (typeof payload.sub !== "string" || payload.sub.length === 0) {
            throw new Error("Authentication token payload is invalid.");
        }

        // jose verifies exp when present; require it explicitly for this auth flow.
        if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
            throw new Error("Authentication token payload is invalid.");
        }

        // Required custom claims. tokenVersion must be present and valid.
        // (DB-side backward compat still defaults missing DB tokenVersion to 0 for legacy users.)
        const tv = (payload as { tokenVersion?: unknown }).tokenVersion;
        if (typeof tv !== "number" || !Number.isInteger(tv) || tv < 0) {
            throw new Error("Authentication token payload is invalid.");
        }

        const role = (payload as { role?: unknown }).role;
        if (typeof role !== "string" || !ALLOWED_ROLES.has(role)) {
            throw new Error("Authentication token payload is invalid.");
        }

        const plan = (payload as { plan?: unknown }).plan;
        if (typeof plan !== "string" || !ALLOWED_PLANS.has(plan)) {
            throw new Error("Authentication token payload is invalid.");
        }

        return payload as VerifiedAuthTokenPayload;
    } catch (error) {
        if (error instanceof Error && error.message === "Authentication token payload is invalid.") {
            throw error;
        }
        // Do not leak token or internal verification details.
        throw new Error("Invalid or expired authentication token.");
    }
}

export function getTrustedJwksUrl(): string {
    return jwksUrl.toString();
}
