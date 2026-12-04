import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";

import { env } from "../config/env.js";

const jwksUrl = new URL("/api/auth/jwks", env.BETTER_AUTH_URL);
const jwks = createRemoteJWKSet(jwksUrl);

export interface VerifiedAuthTokenPayload extends JWTPayload {
    sub: string;
    email?: string;
    name?: string;
    role?: "student" | "tutor" | "admin";
    plan?: "free" | "pro";
}

/**
 * Verifies a BetterAuth-issued JWT using the backend's trusted JWKS endpoint.
 *
 * Security notes:
 * - Verifies signature via JWKS (asymmetric).
 * - Validates issuer and audience against trusted backend config.
 * - Validates exp/nbf/etc through jose jwtVerify.
 * - Never logs token contents.
 */
export async function verifyAuthJwt(token: string): Promise<VerifiedAuthTokenPayload> {
    if (typeof token !== "string" || token.trim().length === 0) {
        throw new Error("Authentication token is required.");
    }

    try {
        const { payload } = await jwtVerify(token, jwks, {
            issuer: env.BETTER_AUTH_URL,
            audience: env.BETTER_AUTH_URL,
        });

        if (typeof payload.sub !== "string" || payload.sub.length === 0) {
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
