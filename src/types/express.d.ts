import type { VerifiedAuthTokenPayload } from "../lib/jwt-verifier.js";

declare global {
    namespace Express {
        interface Request {
            user?: VerifiedAuthTokenPayload;
        }
    }
}

export { };
