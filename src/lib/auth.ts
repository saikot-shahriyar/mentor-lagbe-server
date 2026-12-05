import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { jwt } from "better-auth/plugins";
import { mongodbAdapter } from "@better-auth/mongo-adapter";
import { db, mongoClient } from "../config/db.js";
import { env } from "../config/env.js";

const ALLOWED_SIGNUP_ROLES = ["student", "tutor"] as const;
const isProd = env.NODE_ENV === "production";

type SignupRole = (typeof ALLOWED_SIGNUP_ROLES)[number];

const isAllowedSignupRole = (role: string): role is SignupRole =>
    ALLOWED_SIGNUP_ROLES.includes(role as SignupRole);

export const auth = betterAuth({
    baseURL: env.BETTER_AUTH_URL,
    secret: env.BETTER_AUTH_SECRET,
    trustedOrigins: [env.CLIENT_URL],

    database: mongodbAdapter(db, { client: mongoClient }),

    // BetterAuth "user" model -> our "users" collection
    user: {
        modelName: "users",
        additionalFields: {
            role: {
                type: "string",
                required: false,
                defaultValue: "student",
                input: true, // client may send it on signup; we validate below
            },
            plan: {
                type: "string",
                required: false,
                defaultValue: "free",
                input: false, // client can NEVER set this
            },
            tokenVersion: {
                type: "number",
                required: false,
                defaultValue: 0,
                input: false, // server-only revocation counter
            },
            phone: { type: "string", required: false, input: true },
            bio: { type: "string", required: false, input: true },
        },
    },

    emailAndPassword: {
        enabled: true,
        minPasswordLength: 8,
        requireEmailVerification: false,
        autoSignIn: true,
    },

    // BetterAuth JWT plugin (asymmetric signing, encrypted private key by default).
    // Exposes /api/auth/jwks (public keys) and /api/auth/token (session -> JWT).
    plugins: [
        jwt({
            jwt: {
                issuer: env.BETTER_AUTH_URL,
                audience: env.BETTER_AUTH_URL,
                definePayload: ({ user }) => {
                    const u = user as { role?: unknown; plan?: unknown; tokenVersion?: unknown };
                    const role = typeof u.role === "string" ? u.role : "student";
                    const plan = u.plan === "pro" ? "pro" : "free";
                    const tokenVersion =
                        typeof u.tokenVersion === "number" && Number.isInteger(u.tokenVersion) && u.tokenVersion >= 0
                            ? u.tokenVersion
                            : 0;
                    return { role, plan, tokenVersion };
                },
            },
        }),
    ],

    databaseHooks: {
        user: {
            create: {
                before: async (user) => {
                    const role = (user as { role?: unknown }).role ?? "student";

                    if (typeof role !== "string" || !isAllowedSignupRole(role)) {
                        throw new APIError("BAD_REQUEST", {
                            message:
                                "Invalid role. Public registration allows only student or tutor.",
                        });
                    }

                    // Never trust client-supplied plan during registration.
                    return { data: { ...user, role, plan: "free" } };
                },
            },
            update: {
                before: async (data) => {
                    // Privilege escalation guard: role/plan/tokenVersion changes are server-only.
                    // Trusted admin/payment flows must use direct DB updates, not BetterAuth update endpoints.
                    if ("role" in data) {
                        throw new APIError("BAD_REQUEST", {
                            message: "User role cannot be changed through this endpoint.",
                        });
                    }

                    if ("plan" in data) {
                        throw new APIError("BAD_REQUEST", {
                            message:
                                "Subscription plan cannot be changed through this endpoint.",
                        });
                    }

                    if ("tokenVersion" in data) {
                        throw new APIError("BAD_REQUEST", {
                            message: "Token version cannot be changed through this endpoint.",
                        });
                    }

                    return { data };
                },
            },
        },
    },

    // Needed only when client and server are on different domains in production
    advanced: {
        defaultCookieAttributes: isProd
            ? { sameSite: "none", secure: true }
            : undefined,
    },
});