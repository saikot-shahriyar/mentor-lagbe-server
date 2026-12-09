import type { NextFunction, Request, Response } from "express";
import { ObjectId } from "mongodb";
import type Stripe from "stripe";
import { randomUUID } from "node:crypto";

import { getDB } from "../config/db.js";
import { env } from "../config/env.js";
import { getStripeClient } from "../lib/stripe.js";

type DbUserDoc = {
    _id: ObjectId;
    name?: string;
    email?: string;
    role?: "student" | "tutor" | "admin" | string;
    plan?: "free" | "pro" | string;
    stripeCustomerId?: string;
    stripeSubscriptionId?: string;
    stripeLastCheckoutSessionId?: string;
    stripePendingCheckoutSessionId?: string;
    stripeCheckoutOpToken?: string;
};

function toObjectId(value: string): ObjectId | null {
    if (!ObjectId.isValid(value)) {
        return null;
    }
    return new ObjectId(value);
}

type ReconcileResult =
    | { kind: "active" }
    | { kind: "cleared" }
    | { kind: "pending" };

function isActiveSubscriptionStatus(status: Stripe.Subscription.Status | string | null | undefined): boolean {
    return status === "active" || status === "trialing";
}

/**
 * Reconcile a completed Checkout Session that is still stored as "pending" on the user.
 * - If it belongs to a different user (metadata mismatch) or is not a subscription: clear stale pending markers.
 * - If subscription is active/trialing for this user: bind/sync and report active.
 * - If subscription exists but not active yet (incomplete/etc): keep pending (do not create duplicate).
 * - If subscription is canceled/unpaid/expired: clear pending markers so user can start over.
 */
async function reconcileCompletedCheckoutSession(
    stripe: Stripe,
    session: Stripe.Checkout.Session,
    userObjectId: ObjectId,
): Promise<ReconcileResult> {
    const db = getDB();
    const usersCol = db.collection<DbUserDoc>("users");
    const user = await usersCol.findOne(
        { _id: userObjectId },
        { projection: { _id: 1, role: 1, plan: 1, stripeSubscriptionId: 1, stripePendingCheckoutSessionId: 1 } },
    );
    if (!user) return { kind: "cleared" };

    // Only reconcile the session that is actually pending for this user.
    if (!user.stripePendingCheckoutSessionId || user.stripePendingCheckoutSessionId !== session.id) {
        return { kind: "cleared" };
    }

    const meta = session.metadata ?? {};
    const metaUserId = typeof meta.userId === "string" ? meta.userId.trim() : "";
    const metaRole = typeof meta.userRole === "string" ? meta.userRole.trim() : "";
    const sessionBelongsToUser =
        session.mode === "subscription" &&
        metaUserId === userObjectId.toString() &&
        (metaRole === "student" || metaRole === "tutor") &&
        user.role === metaRole;

    const clearPending = async () => {
        await usersCol.updateOne(
            { _id: userObjectId, stripePendingCheckoutSessionId: session.id },
            { $unset: { stripePendingCheckoutSessionId: "", stripeCheckoutOpToken: "" } },
        );
    };

    if (!sessionBelongsToUser) {
        await clearPending();
        return { kind: "cleared" };
    }

    const subscriptionId =
        typeof session.subscription === "string" ? session.subscription : session.subscription?.id ?? null;
    const customerId = typeof session.customer === "string" ? session.customer : session.customer?.id ?? null;

    if (!subscriptionId) {
        // Completed subscription checkout without subscription id is unexpected; clear to unblock.
        await clearPending();
        return { kind: "cleared" };
    }

    // If user already has a different active subscription, just clear stale pending.
    if (user.stripeSubscriptionId && user.stripeSubscriptionId !== subscriptionId) {
        await clearPending();
        return user.plan === "pro" ? { kind: "active" } : { kind: "cleared" };
    }

    let subscription: Stripe.Subscription;
    try {
        subscription = await stripe.subscriptions.retrieve(subscriptionId);
    } catch {
        // Can't confirm; treat as pending to avoid duplicate subscription creation.
        return { kind: "pending" };
    }

    const subMeta = subscription.metadata ?? {};
    if (subMeta.userId !== userObjectId.toString() || subMeta.userRole !== user.role) {
        await clearPending();
        return { kind: "cleared" };
    }

    const subCustomerId = typeof subscription.customer === "string" ? subscription.customer : subscription.customer?.id ?? customerId;
    const status = subscription.status;

    if (isActiveSubscriptionStatus(status)) {
        const set: Record<string, unknown> = {
            plan: "pro",
            stripeSubscriptionId: subscriptionId,
        };
        if (subCustomerId) set.stripeCustomerId = subCustomerId;
        if (typeof session.id === "string") set.stripeLastCheckoutSessionId = session.id;
        await usersCol.updateOne(
            { _id: userObjectId, $or: [{ stripeSubscriptionId: { $exists: false } } as any, { stripeSubscriptionId: null } as any, { stripeSubscriptionId: subscriptionId }] },
            { $set: set, $unset: { stripePendingCheckoutSessionId: "", stripeCheckoutOpToken: "" } },
        );
        return { kind: "active" };
    }

    if (status === "canceled" || status === "unpaid" || status === "incomplete_expired") {
        const unset: Record<string, ""> = { stripePendingCheckoutSessionId: "", stripeCheckoutOpToken: "" };
        // Only unbind if this subscription is the one stored (or none stored).
        const filter: Record<string, unknown> = { _id: userObjectId, stripePendingCheckoutSessionId: session.id };
        const update: Record<string, unknown> = { $unset: unset };
        if (user.stripeSubscriptionId === subscriptionId) {
            update.$set = { plan: "free" };
            (update.$unset as Record<string, "">).stripeSubscriptionId = "";
        }
        await usersCol.updateOne(filter, update);
        return { kind: "cleared" };
    }

    // incomplete/past_due/trialing-not-started etc: do not create a new checkout; wait for webhook/Stripe.
    // But bind subscription id if it's the same pending session (safe) so invoice webhook can proceed.
    if (!user.stripeSubscriptionId) {
        const set: Record<string, unknown> = { stripeSubscriptionId: subscriptionId };
        if (subCustomerId) set.stripeCustomerId = subCustomerId;
        await usersCol.updateOne(
            { _id: userObjectId, stripePendingCheckoutSessionId: session.id, stripeSubscriptionId: { $exists: false } },
            { $set: set },
        );
    }
    return { kind: "pending" };
}

export async function createCheckoutSession(
    req: Request,
    res: Response,
    next: NextFunction,
): Promise<void> {
    try {
        const sub = req.user?.sub;
        if (typeof sub !== "string" || !sub.trim()) {
            res.status(401).json({
                success: false,
                message: "Unauthorized: valid authentication token required.",
            });
            return;
        }

        const objectId = toObjectId(sub);
        if (!objectId) {
            res.status(401).json({
                success: false,
                message: "Unauthorized: invalid user identity in token.",
            });
            return;
        }

        const db = getDB();
        const user = await db.collection<DbUserDoc>("users").findOne(
            { _id: objectId },
            {
                projection: {
                    _id: 1,
                    name: 1,
                    email: 1,
                    role: 1,
                    plan: 1,
                    stripePendingCheckoutSessionId: 1,
                    stripeCheckoutOpToken: 1,
                },
            },
        );

        if (!user) {
            res.status(404).json({
                success: false,
                message: "User not found.",
            });
            return;
        }

        const role = user.role;
        if (role !== "student" && role !== "tutor") {
            res.status(403).json({
                success: false,
                message: "Only students and tutors can purchase a Pro plan.",
            });
            return;
        }

        if (user.plan === "pro") {
            res.status(400).json({
                success: false,
                message: "You already have a Pro plan.",
            });
            return;
        }

        const email = typeof user.email === "string" ? user.email.trim() : "";
        if (!email) {
            res.status(400).json({
                success: false,
                message: "A valid email address is required to start checkout.",
            });
            return;
        }

        let stripe;
        try {
            stripe = getStripeClient();
        } catch (stripeConfigError) {
            const message =
                stripeConfigError instanceof Error
                    ? stripeConfigError.message
                    : "Stripe is not configured.";
            res.status(503).json({
                success: false,
                message,
            });
            return;
        }

        let opToken = user.stripeCheckoutOpToken ?? undefined;
        let pendingId = user.stripePendingCheckoutSessionId;
        if (pendingId) {
            try {
                const existing = await stripe.checkout.sessions.retrieve(pendingId);
                if (existing.status === "open" && existing.url) {
                    res.status(201).json({
                        success: true,
                        message: "Checkout session created successfully.",
                        data: { sessionId: existing.id, url: existing.url },
                    });
                    return;
                }
                if (existing.status === "expired") {
                    await db.collection("users").updateOne(
                        {
                            _id: objectId,
                            stripePendingCheckoutSessionId: pendingId,
                            ...(opToken ? { stripeCheckoutOpToken: opToken } : {}),
                        },
                        { $unset: { stripePendingCheckoutSessionId: "", stripeCheckoutOpToken: "" } },
                    );
                    pendingId = undefined;
                    opToken = undefined;
                } else if (existing.status === "complete") {
                    // Reconcile stale completed sessions (webhook may have been delayed/missed).
                    const reconciled = await reconcileCompletedCheckoutSession(stripe, existing, user._id);
                    if (reconciled.kind === "active") {
                        res.status(400).json({
                            success: false,
                            message: "You already have a Pro plan.",
                        });
                        return;
                    }
                    if (reconciled.kind === "cleared") {
                        // Session is complete but not an active subscription for this user anymore (or stale).
                        // Pending state was cleared; allow a fresh checkout below.
                        pendingId = undefined;
                        opToken = undefined;
                    } else {
                        // Still pending confirmation/processing (e.g. invoice not bound yet). Do not create a duplicate.
                        res.status(409).json({
                            success: false,
                            message: "A checkout session is already completed. Please refresh and try again if needed.",
                            data: { sessionId: existing.id, status: "pending_confirmation" },
                        });
                        return;
                    }
                } else {
                    // Unknown/non-open state: do not clear another request's state blindly.
                    res.status(409).json({
                        success: false,
                        message: "Unable to start checkout. Please try again.",
                    });
                    return;
                }
            } catch {
                // Stripe API/network error: do not clear pending state; ask user to retry.
                res.status(503).json({
                    success: false,
                    message: "Unable to verify existing checkout session. Please try again.",
                });
                return;
            }
        }
        if (!opToken) {
            const newToken = randomUUID();
            const claim = await db.collection("users").updateOne(
                {
                    _id: objectId,
                    plan: { $ne: "pro" },
                    $or: [{ stripeCheckoutOpToken: { $exists: false } }, { stripeCheckoutOpToken: null }],
                },
                { $set: { stripeCheckoutOpToken: newToken } },
            );
            if (claim.matchedCount === 1) {
                opToken = newToken;
            } else {
                const refetched = await db.collection<DbUserDoc>("users").findOne(
                    { _id: objectId },
                    { projection: { stripeCheckoutOpToken: 1, stripePendingCheckoutSessionId: 1, plan: 1 } },
                );
                if (refetched?.plan === "pro") {
                    res.status(400).json({
                        success: false,
                        message: "You already have a Pro plan.",
                    });
                    return;
                }
                opToken = refetched?.stripeCheckoutOpToken ?? undefined;
                if (refetched?.stripePendingCheckoutSessionId) {
                    try {
                        const existing2 = await stripe.checkout.sessions.retrieve(refetched.stripePendingCheckoutSessionId);
                        if (existing2.status === "open" && existing2.url) {
                            res.status(201).json({
                                success: true,
                                message: "Checkout session created successfully.",
                                data: { sessionId: existing2.id, url: existing2.url },
                            });
                            return;
                        }
                        if (existing2.status === "expired") {
                            await db.collection("users").updateOne(
                                {
                                    _id: objectId,
                                    stripePendingCheckoutSessionId: refetched.stripePendingCheckoutSessionId,
                                    ...(opToken ? { stripeCheckoutOpToken: opToken } : {}),
                                },
                                { $unset: { stripePendingCheckoutSessionId: "", stripeCheckoutOpToken: "" } },
                            );
                            pendingId = undefined;
                        } else if (existing2.status === "complete") {
                            const reconciled2 = await reconcileCompletedCheckoutSession(stripe, existing2, objectId);
                            if (reconciled2.kind === "active") {
                                res.status(400).json({ success: false, message: "You already have a Pro plan." });
                                return;
                            }
                            if (reconciled2.kind === "cleared") {
                                pendingId = undefined;
                                opToken = undefined;
                            } else {
                                res.status(409).json({
                                    success: false,
                                    message: "A checkout session is already completed. Please refresh and try again if needed.",
                                    data: { sessionId: existing2.id, status: "pending_confirmation" },
                                });
                                return;
                            }
                        } else {
                            res.status(409).json({
                                success: false,
                                message: "Unable to start checkout. Please try again.",
                            });
                            return;
                        }
                    } catch {
                        res.status(503).json({
                            success: false,
                            message: "Unable to verify existing checkout session. Please try again.",
                        });
                        return;
                    }
                }
                if (!opToken) {
                    res.status(409).json({
                        success: false,
                        message: "Unable to start checkout. Please try again.",
                    });
                    return;
                }
            }
        }
        const idempotencyKey = `ml_op_${user._id.toString()}_${opToken}`;

        const isTutor = role === "tutor";
        const unitAmount = isTutor ? 1500 : 1000; // cents (USD): tutor $15/month, student $10/month
        const productName = isTutor ? "MentorLagbe Tutor Pro Plan" : "MentorLagbe Student Pro Plan";

        const subscriptionMetadata = {
            userId: user._id.toString(),
            userEmail: email,
            userName: typeof user.name === "string" ? user.name : "",
            userRole: role,
            planName: "Pro",
        };

        let session = await stripe.checkout.sessions.create(
            {
                mode: "subscription",
                currency: "usd",
                line_items: [
                    {
                        quantity: 1,
                        price_data: {
                            currency: "usd",
                            unit_amount: unitAmount,
                            recurring: {
                                interval: "month",
                            },
                            product_data: {
                                name: productName,
                            },
                        },
                    },
                ],
                customer_email: email,
                success_url: `${env.CLIENT_URL}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
                cancel_url: `${env.CLIENT_URL}/payment/cancel`,
                metadata: subscriptionMetadata,
                subscription_data: {
                    metadata: subscriptionMetadata,
                },
            },
            { idempotencyKey },
        );

        if (session.status && session.status !== "open") {
            await db.collection("users").updateOne(
                { _id: objectId, stripeCheckoutOpToken: opToken },
                { $unset: { stripePendingCheckoutSessionId: "", stripeCheckoutOpToken: "" } },
            );
            res.status(409).json({
                success: false,
                message: "Unable to start checkout. Please try again.",
            });
            return;
        }

        if (!session.url) {
            res.status(502).json({
                success: false,
                message: "Stripe did not return a Checkout URL.",
            });
            return;
        }

        const saveResult = await db.collection("users").updateOne(
            { _id: objectId, stripeCheckoutOpToken: opToken },
            { $set: { stripePendingCheckoutSessionId: session.id } },
        );
        if (saveResult.matchedCount === 0) {
            // Operation token changed; recover current state.
            const refetched = await db.collection<DbUserDoc>("users").findOne(
                { _id: objectId },
                { projection: { stripePendingCheckoutSessionId: 1 } },
            );
            const curPending = refetched?.stripePendingCheckoutSessionId;
            if (curPending) {
                try {
                    const cur = await stripe.checkout.sessions.retrieve(curPending);
                    if (cur.status === "open" && cur.url) {
                        res.status(201).json({
                            success: true,
                            message: "Checkout session created successfully.",
                            data: { sessionId: cur.id, url: cur.url },
                        });
                        return;
                    }
                } catch {
                    // fall through
                }
            }
            res.status(409).json({
                success: false,
                message: "Checkout session could not be finalized. Please try again.",
            });
            return;
        }

        res.status(201).json({
            success: true,
            message: "Checkout session created successfully.",
            data: {
                sessionId: session.id,
                url: session.url,
            },
        });
    } catch (error) {
        // Do not leak Stripe internals; log server-side only if needed, but avoid secrets.
        next(error);
    }
}

async function handleCheckoutSessionCompleted(stripe: Stripe, event: Stripe.Event): Promise<void> {
    const session = event.data.object as Stripe.Checkout.Session;
    if (session.mode !== "subscription") {
        return;
    }
    const meta = session.metadata ?? {};
    const userIdRaw = typeof meta.userId === "string" ? meta.userId.trim() : "";
    if (!userIdRaw || !ObjectId.isValid(userIdRaw)) {
        return;
    }
    const userRoleMeta = typeof meta.userRole === "string" ? meta.userRole.trim() : "";
    if (userRoleMeta && userRoleMeta !== "student" && userRoleMeta !== "tutor") {
        return;
    }
    const subscriptionId =
        typeof session.subscription === "string" ? session.subscription : session.subscription?.id ?? null;
    const customerId =
        typeof session.customer === "string" ? session.customer : session.customer?.id ?? null;

    const db = getDB();
    const usersCol = db.collection<DbUserDoc>("users");
    const userObjectId = new ObjectId(userIdRaw);
    const user = await usersCol.findOne({ _id: userObjectId });
    if (!user) return;
    if ((userRoleMeta === "student" || userRoleMeta === "tutor") && user.role !== userRoleMeta) {
        return;
    }

    const setUpdate: Record<string, unknown> = {};
    if (customerId) setUpdate.stripeCustomerId = customerId;
    if (typeof session.id === "string" && session.id) setUpdate.stripeLastCheckoutSessionId = session.id;

    // Clear pending checkout state once we see the matching session is terminal/owned by this user.
    // This prevents a completed session from blocking future legitimate checkouts when invoice
    // processing is delayed or arrives out of order.
    const clearPendingForThisSession = {
        $unset: { stripePendingCheckoutSessionId: "", stripeCheckoutOpToken: "" } as const,
    };

    if (subscriptionId) {
        if (!user.stripeSubscriptionId) {
            // Only bind a new subscription when this checkout session is the one the user started.
            if (!user.stripePendingCheckoutSessionId || session.id !== user.stripePendingCheckoutSessionId) {
                return;
            }
            // Extra safety: retrieve subscription and confirm metadata ownership/role before binding.
            let subscription: Stripe.Subscription;
            try {
                subscription = await stripe.subscriptions.retrieve(subscriptionId);
            } catch {
                throw new Error("Unable to retrieve subscription for checkout.session.completed; retry later.");
            }
            const subMeta = subscription.metadata ?? {};
            if (subMeta.userId !== userIdRaw || subMeta.userRole !== user.role) {
                // Metadata mismatch: do not bind. Clear pending only if it matches this session to avoid deadlock.
                await usersCol.updateOne(
                    { _id: userObjectId, stripePendingCheckoutSessionId: session.id },
                    clearPendingForThisSession,
                );
                return;
            }
            const subCustomerId =
                typeof subscription.customer === "string" ? subscription.customer : subscription.customer?.id ?? customerId;
            if (subCustomerId) setUpdate.stripeCustomerId = subCustomerId;
            setUpdate.stripeSubscriptionId = subscriptionId;

            // Bind subscription (ownership proven). Clear pending only when active/trialing or terminal.
            // If incomplete/past_due, keep pending marker so createCheckoutSession cannot create a duplicate.
            const subStatus = subscription.status;
            const subIsActive = isSubscriptionActiveStatus(subStatus);
            const subIsTerminal = subStatus === "canceled" || subStatus === "unpaid" || subStatus === "incomplete_expired";
            const bindUpdate: Record<string, unknown> = { $set: setUpdate };
            if (subIsActive || subIsTerminal) {
                (bindUpdate as any).$unset = { stripePendingCheckoutSessionId: "", stripeCheckoutOpToken: "" };
            }
            if (subIsActive) {
                (setUpdate as Record<string, unknown>).plan = "pro";
            }

            const result = await usersCol.updateOne(
                {
                    _id: userObjectId,
                    stripeSubscriptionId: { $exists: false },
                    stripePendingCheckoutSessionId: session.id,
                },
                bindUpdate,
            );
            if (result.matchedCount === 0) {
                // Another process handled it; best-effort clear if this session is still pending and now safe.
                if (subIsActive || subIsTerminal) {
                    await usersCol.updateOne(
                        { _id: userObjectId, stripePendingCheckoutSessionId: session.id },
                        clearPendingForThisSession,
                    );
                }
                return;
            }
            return;
        }

        if (user.stripeSubscriptionId !== subscriptionId) {
            // Different subscription than the one currently associated. Do not overwrite.
            // If this event corresponds to the user's pending session (e.g. stale/old flow), clear pending.
            if (user.stripePendingCheckoutSessionId && session.id === user.stripePendingCheckoutSessionId) {
                await usersCol.updateOne(
                    { _id: userObjectId, stripePendingCheckoutSessionId: session.id },
                    clearPendingForThisSession,
                );
            }
            return;
        }

        // Idempotent re-association for same subscription.
        // Only clear pending when subscription is active/trialing or terminal to avoid duplicate checkout during incomplete states.
        setUpdate.stripeSubscriptionId = subscriptionId;
        let clearPending = false;
        try {
            const existingSub = await stripe.subscriptions.retrieve(subscriptionId);
            const st = existingSub.status;
            clearPending = isSubscriptionActiveStatus(st) || st === "canceled" || st === "unpaid" || st === "incomplete_expired";
            if (isSubscriptionActiveStatus(st)) setUpdate.plan = "pro";
            if (st === "canceled" || st === "unpaid" || st === "incomplete_expired") {
                // Don't force plan=free here; deletion/update handlers own terminal transitions, but safe to unbind pending.
            }
        } catch {
            // If we can't confirm status, be conservative: keep pending markers.
            clearPending = false;
        }
        const sameSubUpdate: Record<string, unknown> = { $set: setUpdate };
        if (clearPending) sameSubUpdate.$unset = { stripePendingCheckoutSessionId: "", stripeCheckoutOpToken: "" };
        await usersCol.updateOne(
            { _id: userObjectId, stripeSubscriptionId: subscriptionId },
            sameSubUpdate,
        );
        return;
    }

    // No subscription id in event: only set non-subscription association fields if no current sub stored.
    if (Object.keys(setUpdate).length === 0) {
        await usersCol.updateOne(
            { _id: userObjectId, stripePendingCheckoutSessionId: session.id },
            clearPendingForThisSession,
        );
        return;
    }
    await usersCol.updateOne(
        {
            _id: userObjectId,
            $or: [{ stripeSubscriptionId: { $exists: false } } as any, { stripeSubscriptionId: null } as any],
            ...(user.stripePendingCheckoutSessionId ? { stripePendingCheckoutSessionId: session.id } : {}),
        },
        { $set: setUpdate, ...clearPendingForThisSession },
    );
}

function extractInvoiceSubscriptionId(invoice: Stripe.Invoice): string | null {
    const invAny = invoice as {
        parent?: {
            type?: string;
            subscription_details?: { subscription?: string | { id?: string } | null } | null;
        } | null;
        subscription?: string | { id?: string } | null;
    };
    if (invAny.parent?.type === "subscription_details" && invAny.parent?.subscription_details?.subscription) {
        const subRef = invAny.parent.subscription_details.subscription;
        return typeof subRef === "string" ? subRef : subRef.id ?? null;
    }
    if (invAny.subscription) {
        const legacySub = invAny.subscription;
        return typeof legacySub === "string" ? legacySub : legacySub.id ?? null;
    }
    // Stripe newer API shapes can expose subscription on lines/parent differently; best-effort fallback.
    const anyInv = invoice as unknown as { lines?: { data?: Array<{ parent?: { subscription_item_details?: { subscription?: string | { id?: string } | null } } }> } };
    const lineSub = anyInv.lines?.data?.[0]?.parent?.subscription_item_details?.subscription;
    if (lineSub) return typeof lineSub === "string" ? lineSub : lineSub.id ?? null;
    return null;
}

function isSubscriptionActiveStatus(status: Stripe.Subscription.Status | string | null | undefined): boolean {
    return status === "active" || status === "trialing";
}

async function handleInvoicePaid(stripe: Stripe, event: Stripe.Event): Promise<void> {
    const invoice = event.data.object as Stripe.Invoice;
    const subscriptionId = extractInvoiceSubscriptionId(invoice);
    if (!subscriptionId) {
        // Not a subscription invoice; ignore for subscription sync.
        return;
    }

    const subscription = await stripe.subscriptions.retrieve(subscriptionId);
    const meta = subscription.metadata ?? {};
    const userIdRaw = typeof meta.userId === "string" ? meta.userId.trim() : "";
    const userRoleRaw = typeof meta.userRole === "string" ? meta.userRole.trim() : "";
    const userEmailMeta = typeof meta.userEmail === "string" ? meta.userEmail.trim() : "";
    const userNameMeta = typeof meta.userName === "string" ? meta.userName.trim() : "";
    const planNameMeta = typeof meta.planName === "string" ? meta.planName.trim() : "Pro";

    if (!userIdRaw || !ObjectId.isValid(userIdRaw)) {
        throw new Error("Invalid or missing userId in subscription metadata.");
    }
    if (userRoleRaw !== "student" && userRoleRaw !== "tutor") {
        throw new Error("Invalid userRole in subscription metadata.");
    }

    const db = getDB();
    const usersCol = db.collection<DbUserDoc>("users");
    const userObjectId = new ObjectId(userIdRaw);
    const user = await usersCol.findOne({ _id: userObjectId });
    if (!user) {
        throw new Error("User not found for subscription metadata userId.");
    }
    if (user.role !== userRoleRaw) {
        throw new Error("User role does not match subscription metadata role.");
    }

    // Stale event protection: if user already has a different current subscription, ignore.
    if (user.stripeSubscriptionId && user.stripeSubscriptionId !== subscriptionId) {
        return;
    }

    if (!user.stripeSubscriptionId) {
        // Bind only when we can prove this subscription belongs to the user's pending checkout.
        if (!user.stripePendingCheckoutSessionId) {
            return;
        }
        let ownsSubscription = false;
        try {
            const sessions = await stripe.checkout.sessions.list({ subscription: subscriptionId, limit: 10 });
            ownsSubscription = sessions.data.some((s) => s.id && s.id === user.stripePendingCheckoutSessionId);
        } catch {
            throw new Error("Unable to verify checkout session for unbound subscription invoice; retry later.");
        }
        if (!ownsSubscription) {
            return;
        }
        // Atomically bind the subscription to this user (only if still unbound and pending matches).
        const bindSet: Record<string, unknown> = { stripeSubscriptionId: subscriptionId };
        const subCustomerId = typeof subscription.customer === "string" ? subscription.customer : subscription.customer?.id;
        if (subCustomerId) bindSet.stripeCustomerId = subCustomerId;
        // Bind subscription now (proven ownership). Clear pending markers only when subscription is already active/trialing;
        // otherwise keep pending marker to prevent duplicate checkout creation while Stripe completes activation.
        const bindUnset: Record<string, ""> = {};
        if (isSubscriptionActiveStatus(subscription.status)) {
            bindUnset.stripePendingCheckoutSessionId = "";
            bindUnset.stripeCheckoutOpToken = "";
        }
        const bindUpdate: Record<string, unknown> = { $set: bindSet };
        if (Object.keys(bindUnset).length > 0) bindUpdate.$unset = bindUnset;
        const bound = await usersCol.updateOne(
            {
                _id: userObjectId,
                $or: [{ stripeSubscriptionId: { $exists: false } } as any, { stripeSubscriptionId: null } as any],
                stripePendingCheckoutSessionId: user.stripePendingCheckoutSessionId,
            },
            bindUpdate,
        );
        if (bound.matchedCount === 0) {
            // Re-read; if already bound to same subscription by another handler, continue.
            const refreshed = await usersCol.findOne({ _id: userObjectId }, { projection: { stripeSubscriptionId: 1 } });
            if (refreshed?.stripeSubscriptionId !== subscriptionId) {
                throw new Error("Subscription binding race; retry later.");
            }
        }
    }

    const invoiceId = invoice.id;
    if (!invoiceId) {
        throw new Error("Invoice ID missing from Stripe invoice event.");
    }

    const paymentsCol = db.collection("payments");
    const existingPayment = await paymentsCol.findOne({ transactionId: invoiceId });
    if (existingPayment) {
        // Idempotent: ensure user is pro and sync subscription ids only if this is the current subscription.
        const sync: Record<string, unknown> = { stripeSubscriptionId: subscriptionId };
        const subCustomerId = typeof subscription.customer === "string" ? subscription.customer : subscription.customer?.id;
        if (subCustomerId) sync.stripeCustomerId = subCustomerId;
        if (user.plan !== "pro" && isSubscriptionActiveStatus(subscription.status)) sync.plan = "pro";
        if (isSubscriptionActiveStatus(subscription.status)) {
            // Safe cleanup for matching current subscription.
            await usersCol.updateOne(
                { _id: userObjectId, stripeSubscriptionId: subscriptionId },
                { $set: sync, $unset: { stripePendingCheckoutSessionId: "", stripeCheckoutOpToken: "" } },
            );
        } else {
            await usersCol.updateOne(
                { _id: userObjectId, stripeSubscriptionId: subscriptionId },
                { $set: sync },
            );
        }
        return;
    }

    const amountPaid = typeof invoice.amount_paid === "number" ? invoice.amount_paid : 0;
    const currency = typeof invoice.currency === "string" ? invoice.currency.toUpperCase() : "USD";
    const paidAtUnix =
        (invoice as unknown as { status_transitions?: { paid_at?: number | null } }).status_transitions?.paid_at
        ?? (typeof invoice.created === "number" ? invoice.created : null);
    const paidAt = paidAtUnix ? new Date(paidAtUnix * 1000) : new Date();

    let stripeSessionId = "";
    const billingReason = (invoice as unknown as { billing_reason?: string | null }).billing_reason;
    if (billingReason === "subscription_create" && subscriptionId) {
        try {
            const sessions = await stripe.checkout.sessions.list({
                subscription: subscriptionId,
                limit: 10,
            });
            const completed = sessions.data.find((s) => s.status === "complete" || s.payment_status === "paid");
            if (completed?.id) {
                stripeSessionId = completed.id;
            }
        } catch {
            // best effort; leave empty if lookup fails
        }
    }

    const paymentDoc = {
        userEmail: userEmailMeta || (typeof user.email === "string" ? user.email : ""),
        userName: userNameMeta || (typeof user.name === "string" ? user.name : ""),
        userRole: userRoleRaw,
        planName: planNameMeta || "Pro",
        amount: amountPaid / 100,
        currency,
        transactionId: invoiceId,
        stripeSessionId,
        paymentStatus: "paid",
        paidAt,
        createdAt: new Date(),
    };

    try {
        await paymentsCol.insertOne(paymentDoc);
    } catch (err) {
        // If a unique/index race happened, treat as idempotent success if record now exists.
        const doc = await paymentsCol.findOne({ transactionId: invoiceId });
        if (doc) {
            const sync2: Record<string, unknown> = { stripeSubscriptionId: subscriptionId };
            const subCustomerId2 = typeof subscription.customer === "string" ? subscription.customer : subscription.customer?.id;
            if (subCustomerId2) sync2.stripeCustomerId = subCustomerId2;
            if (user.plan !== "pro" && isSubscriptionActiveStatus(subscription.status)) sync2.plan = "pro";
            const upd: Record<string, unknown> = { $set: sync2 };
            if (isSubscriptionActiveStatus(subscription.status)) {
                upd.$unset = { stripePendingCheckoutSessionId: "", stripeCheckoutOpToken: "" };
            }
            await usersCol.updateOne(
                { _id: userObjectId, stripeSubscriptionId: subscriptionId },
                upd,
            );
            return;
        }
        throw err;
    }

    // Only activate Pro when Stripe confirms the subscription is actually active/trialing.
    // (invoice.paid is the payment signal; subscription status guards against incomplete states.)
    const finalSync: Record<string, unknown> = { stripeSubscriptionId: subscriptionId };
    const subCustomerIdFinal = typeof subscription.customer === "string" ? subscription.customer : subscription.customer?.id;
    if (subCustomerIdFinal) finalSync.stripeCustomerId = subCustomerIdFinal;
    if (isSubscriptionActiveStatus(subscription.status)) {
        finalSync.plan = "pro";
        // Clear pending checkout markers once we've recorded a successful paid invoice for this sub.
        finalSync.stripePendingCheckoutSessionId = undefined;
        finalSync.stripeCheckoutOpToken = undefined;
    }
    const unset: Record<string, ""> = {};
    if (isSubscriptionActiveStatus(subscription.status)) {
        unset.stripePendingCheckoutSessionId = "";
        unset.stripeCheckoutOpToken = "";
    }
    const updateDoc: Record<string, unknown> = { $set: finalSync };
    // Do not persist undefined sentinel
    delete (finalSync as Record<string, unknown>).stripePendingCheckoutSessionId;
    delete (finalSync as Record<string, unknown>).stripeCheckoutOpToken;
    if (Object.keys(unset).length > 0) updateDoc.$unset = unset;

    await usersCol.updateOne(
        {
            _id: userObjectId,
            stripeSubscriptionId: subscriptionId,
        },
        updateDoc,
    );
}

async function handleInvoicePaymentFailed(_stripe: Stripe, event: Stripe.Event): Promise<void> {
    const invoice = event.data.object as Stripe.Invoice;
    // Do not create successful payment records. Avoid guessing policy on initial failure;
    // Stripe subscription.updated/deleted will drive plan changes (e.g. past_due -> keep, unpaid/canceled -> free).
    // We intentionally do not downgrade here to avoid blocking access during Stripe's retry window.
    void invoice;
}

async function handleSubscriptionUpdated(_stripe: Stripe, event: Stripe.Event): Promise<void> {
    const sub = event.data.object as Stripe.Subscription;
    const meta = sub.metadata ?? {};
    const userIdRaw = typeof meta.userId === "string" ? meta.userId.trim() : "";
    if (!userIdRaw || !ObjectId.isValid(userIdRaw)) {
        return;
    }
    const userRoleMeta = typeof meta.userRole === "string" ? meta.userRole.trim() : "";
    if (userRoleMeta !== "student" && userRoleMeta !== "tutor") {
        return;
    }

    const db = getDB();
    const usersCol = db.collection<DbUserDoc>("users");
    const userObjectId = new ObjectId(userIdRaw);
    const user = await usersCol.findOne({ _id: userObjectId });
    if (!user) return;
    if (user.role !== userRoleMeta) {
        return;
    }

    const status = sub.status;
    const baseFilter = {
        _id: userObjectId,
        stripeSubscriptionId: sub.id,
    };
    const customerId = typeof sub.customer === "string" ? sub.customer : sub.customer?.id ?? null;

    if (status === "active" || status === "trialing") {
        const set: Record<string, unknown> = { plan: "pro" };
        if (customerId) set.stripeCustomerId = customerId;
        await usersCol.updateOne(baseFilter, { $set: set, $unset: { stripePendingCheckoutSessionId: "", stripeCheckoutOpToken: "" } });
        return;
    }
    if (status === "past_due") {
        // Keep access during Stripe retry window; do not downgrade immediately.
        const set: Record<string, unknown> = {};
        if (customerId) set.stripeCustomerId = customerId;
        if (Object.keys(set).length > 0) {
            await usersCol.updateOne(baseFilter, { $set: set });
        }
        return;
    }
    if (status === "canceled" || status === "unpaid" || status === "incomplete_expired") {
        // Downgrade and unbind only this subscription. Also clear pending markers if they belong to this stale flow.
        await usersCol.updateOne(baseFilter, { $set: { plan: "free" }, $unset: { stripeSubscriptionId: "", stripePendingCheckoutSessionId: "", stripeCheckoutOpToken: "" } });
        return;
    }
    // For other statuses (e.g. incomplete, paused) be conservative: do not flip plan.
    if (customerId) {
        await usersCol.updateOne(baseFilter, { $set: { stripeCustomerId: customerId } });
    }
}

async function handleSubscriptionDeleted(_stripe: Stripe, event: Stripe.Event): Promise<void> {
    const sub = event.data.object as Stripe.Subscription;
    const meta = sub.metadata ?? {};
    const userIdRaw = typeof meta.userId === "string" ? meta.userId.trim() : "";
    if (!userIdRaw || !ObjectId.isValid(userIdRaw)) {
        return;
    }
    const userRoleMeta = typeof meta.userRole === "string" ? meta.userRole.trim() : "";
    if (userRoleMeta !== "student" && userRoleMeta !== "tutor") {
        return;
    }
    const db = getDB();
    const usersCol = db.collection<DbUserDoc>("users");
    const userObjectId = new ObjectId(userIdRaw);
    const user = await usersCol.findOne({ _id: userObjectId });
    if (!user) return;
    if (user.role !== userRoleMeta) {
        return;
    }
    await usersCol.updateOne(
        { _id: userObjectId, stripeSubscriptionId: sub.id },
        { $set: { plan: "free" }, $unset: { stripeSubscriptionId: "", stripePendingCheckoutSessionId: "", stripeCheckoutOpToken: "" } },
    );
}

function getSessionSubscriptionId(session: Stripe.Checkout.Session): string | null {
    return typeof session.subscription === "string" ? session.subscription : session.subscription?.id ?? null;
}
function getSessionCustomerId(session: Stripe.Checkout.Session): string | null {
    return typeof session.customer === "string" ? session.customer : session.customer?.id ?? null;
}

export async function verifyCheckoutSession(
    req: Request,
    res: Response,
    next: NextFunction,
): Promise<void> {
    try {
        const sub = req.user?.sub;
        if (typeof sub !== "string" || !sub.trim()) {
            res.status(401).json({ success: false, message: "Unauthorized: valid authentication token required." });
            return;
        }
        const userObjectId = toObjectId(sub);
        if (!userObjectId) {
            res.status(401).json({ success: false, message: "Unauthorized: invalid user identity in token." });
            return;
        }

        const sessionId = typeof req.body?.sessionId === "string" ? req.body.sessionId.trim() : "";
        if (!sessionId || !sessionId.startsWith("cs_")) {
            res.status(400).json({ success: false, message: "A valid Stripe Checkout Session ID is required." });
            return;
        }

        let stripe: Stripe;
        try {
            stripe = getStripeClient();
        } catch (stripeConfigError) {
            const message = stripeConfigError instanceof Error ? stripeConfigError.message : "Stripe is not configured.";
            res.status(503).json({ success: false, message });
            return;
        }

        let session: Stripe.Checkout.Session;
        try {
            session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ["subscription"] });
        } catch {
            res.status(404).json({ success: false, message: "Checkout session not found." });
            return;
        }

        // Verify ownership against authenticated user via Stripe metadata (source of truth).
        const meta = session.metadata ?? {};
        const metaUserId = typeof meta.userId === "string" ? meta.userId.trim() : "";
        const metaRole = typeof meta.userRole === "string" ? meta.userRole.trim() : "";
        if (metaUserId !== userObjectId.toString() || (metaRole !== "student" && metaRole !== "tutor")) {
            res.status(403).json({ success: false, message: "Forbidden: this checkout session does not belong to the authenticated user." });
            return;
        }

        const db = getDB();
        const usersCol = db.collection<DbUserDoc>("users");
        const user = await usersCol.findOne(
            { _id: userObjectId },
            { projection: { _id: 1, role: 1, plan: 1, stripeSubscriptionId: 1, stripeCustomerId: 1, stripePendingCheckoutSessionId: 1 } },
        );
        if (!user) {
            res.status(404).json({ success: false, message: "User not found." });
            return;
        }
        if (user.role !== metaRole) {
            res.status(403).json({ success: false, message: "Forbidden: checkout session role does not match user role." });
            return;
        }

        const subscriptionId = getSessionSubscriptionId(session);
        const customerId = getSessionCustomerId(session);
        let subscriptionStatus: string | null = null;
        let subscription: Stripe.Subscription | null = null;
        if (subscriptionId) {
            const subObj = session.subscription;
            if (subObj && typeof subObj === "object" && "status" in subObj) {
                subscription = subObj as Stripe.Subscription;
            } else {
                try {
                    subscription = await stripe.subscriptions.retrieve(subscriptionId);
                } catch {
                    subscription = null;
                }
            }
            subscriptionStatus = subscription?.status ?? null;
        }

        // Safe reconciliation: only for this user's session and only using Stripe-verified facts.
        // This helps when webhook delivery is delayed, but never trusts client-sent status.
        if (session.mode === "subscription" && session.status === "complete" && subscription && subscriptionId) {
            const subMeta = subscription.metadata ?? {};
            const subOwned = subMeta.userId === userObjectId.toString() && subMeta.userRole === user.role;
            const canBind =
                subOwned &&
                (!user.stripeSubscriptionId || user.stripeSubscriptionId === subscriptionId) &&
                (!user.stripePendingCheckoutSessionId || user.stripePendingCheckoutSessionId === session.id);

            if (canBind) {
                const set: Record<string, unknown> = { stripeLastCheckoutSessionId: session.id };
                if (customerId) set.stripeCustomerId = customerId;
                if (subscriptionId) set.stripeSubscriptionId = subscriptionId;

                const isActive = isActiveSubscriptionStatus(subscription.status);
                const isTerminal = subscription.status === "canceled" || subscription.status === "unpaid" || subscription.status === "incomplete_expired";
                if (isActive) {
                    set.plan = "pro";
                }

                const unset: Record<string, ""> = {};
                // Clear pending only when it matches this session AND the subscription is in a safe terminal/active state.
                // For incomplete/past_due, keep pending to prevent duplicate checkout creation.
                if (user.stripePendingCheckoutSessionId === session.id && (isActive || isTerminal)) {
                    unset.stripePendingCheckoutSessionId = "";
                    unset.stripeCheckoutOpToken = "";
                }
                // If terminal and this is the stored subscription, unbind it.
                if (isTerminal && user.stripeSubscriptionId === subscriptionId) {
                    set.plan = "free";
                    unset.stripeSubscriptionId = "";
                }

                const update: Record<string, unknown> = { $set: set };
                if (Object.keys(unset).length > 0) update.$unset = unset;
                await usersCol.updateOne(
                    {
                        _id: userObjectId,
                        $or: [{ stripeSubscriptionId: { $exists: false } } as any, { stripeSubscriptionId: null } as any, { stripeSubscriptionId: subscriptionId }],
                    },
                    update,
                );
            }
        }

        const freshUser = await usersCol.findOne(
            { _id: userObjectId },
            { projection: { plan: 1, stripeSubscriptionId: 1 } },
        );

        const paidOrActive =
            session.payment_status === "paid" ||
            subscriptionStatus === "active" ||
            subscriptionStatus === "trialing";
        const isPro = freshUser?.plan === "pro";
        const confirmed = Boolean(isPro && paidOrActive && (!subscriptionId || freshUser?.stripeSubscriptionId === subscriptionId));

        res.status(200).json({
            success: true,
            message: confirmed
                ? "Payment confirmed and subscription is active."
                : "Checkout session verified. Payment confirmation is still pending.",
            data: {
                sessionId: session.id,
                sessionStatus: session.status ?? null,
                paymentStatus: session.payment_status ?? null,
                subscriptionId,
                subscriptionStatus,
                plan: freshUser?.plan === "pro" ? "pro" : "free",
                confirmed,
            },
        });
    } catch (error) {
        next(error);
    }
}

export async function handleStripeWebhook(
    req: Request,
    res: Response,
): Promise<void> {
    const sigHeader = req.headers["stripe-signature"];
    if (typeof sigHeader !== "string" || !sigHeader.trim()) {
        res.status(400).json({
            success: false,
            message: "Missing stripe-signature header.",
        });
        return;
    }

    const webhookSecret = env.STRIPE_WEBHOOK_SECRET?.trim();
    if (!webhookSecret) {
        res.status(503).json({
            success: false,
            message: "Stripe webhook is not configured.",
        });
        return;
    }

    if (!Buffer.isBuffer(req.body)) {
        res.status(400).json({
            success: false,
            message: "Invalid webhook payload.",
        });
        return;
    }

    let stripe: Stripe;
    try {
        stripe = getStripeClient();
    } catch (stripeConfigError) {
        const message =
            stripeConfigError instanceof Error
                ? stripeConfigError.message
                : "Stripe is not configured.";
        res.status(503).json({
            success: false,
            message,
        });
        return;
    }

    let event: Stripe.Event;
    try {
        event = stripe.webhooks.constructEvent(req.body, sigHeader, webhookSecret);
    } catch {
        res.status(400).json({
            success: false,
            message: "Invalid Stripe webhook signature.",
        });
        return;
    }

    // Stripe Test Mode only: never process live-mode events.
    if (event.livemode !== false) {
        res.status(400).json({
            success: false,
            message: "Stripe live mode events are not supported.",
        });
        return;
    }

    try {
        switch (event.type) {
            case "checkout.session.completed":
                await handleCheckoutSessionCompleted(stripe, event);
                break;
            case "invoice.paid":
                await handleInvoicePaid(stripe, event);
                break;
            case "invoice.payment_failed":
                await handleInvoicePaymentFailed(stripe, event);
                break;
            case "customer.subscription.updated":
                await handleSubscriptionUpdated(stripe, event);
                break;
            case "customer.subscription.deleted":
                await handleSubscriptionDeleted(stripe, event);
                break;
            default:
                break;
        }
    } catch (error) {
        // Allow Stripe to retry on processing failures.
        throw error;
    }

    res.status(200).json({ received: true });
}
