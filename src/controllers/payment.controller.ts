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
                } else if (existing.status === "complete") {
                    // Do not create a new checkout if the session is complete but may not be synced yet.
                    res.status(409).json({
                        success: false,
                        message: "A checkout session is already completed. Please refresh and try again if needed.",
                    });
                    return;
                } else {
                    // Unknown/non-open state: do not clear another request's state blindly.
                    res.status(409).json({
                        success: false,
                        message: "Unable to start checkout. Please try again.",
                    });
                    return;
                }
                pendingId = undefined;
                opToken = undefined;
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
                            res.status(409).json({
                                success: false,
                                message: "A checkout session is already completed. Please refresh and try again if needed.",
                            });
                            return;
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

async function handleCheckoutSessionCompleted(_stripe: Stripe, event: Stripe.Event): Promise<void> {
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

    if (subscriptionId) {
        if (!user.stripeSubscriptionId) {
            if (!user.stripePendingCheckoutSessionId || session.id !== user.stripePendingCheckoutSessionId) {
                return;
            }
            setUpdate.stripeSubscriptionId = subscriptionId;
            const result = await usersCol.updateOne(
                {
                    _id: userObjectId,
                    stripeSubscriptionId: { $exists: false },
                    stripePendingCheckoutSessionId: session.id,
                },
                { $set: setUpdate, $unset: { stripePendingCheckoutSessionId: "", stripeCheckoutOpToken: "" } },
            );
            if (result.matchedCount === 0) {
                return;
            }
            return;
        }
        if (user.stripeSubscriptionId !== subscriptionId) {
            return;
        }
        // Idempotent re-association for same subscription
        setUpdate.stripeSubscriptionId = subscriptionId;
        await usersCol.updateOne(
            {
                _id: userObjectId,
                stripeSubscriptionId: subscriptionId,
            },
            { $set: setUpdate, $unset: { stripePendingCheckoutSessionId: "", stripeCheckoutOpToken: "" } },
        );
        return;
    }

    // No subscription id in event: only set non-subscription association fields if no current sub stored.
    if (Object.keys(setUpdate).length === 0) {
        await usersCol.updateOne(
            { _id: userObjectId, $or: [{ stripePendingCheckoutSessionId: { $exists: true } }, { stripeCheckoutOpToken: { $exists: true } }] },
            { $unset: { stripePendingCheckoutSessionId: "", stripeCheckoutOpToken: "" } },
        );
        return;
    }
    await usersCol.updateOne(
        {
            _id: userObjectId,
            $or: [{ stripeSubscriptionId: { $exists: false } }],
        },
        { $set: setUpdate, $unset: { stripePendingCheckoutSessionId: "", stripeCheckoutOpToken: "" } },
    );
}

async function handleInvoicePaid(stripe: Stripe, event: Stripe.Event): Promise<void> {
    const invoice = event.data.object as Stripe.Invoice;
    let subscriptionId: string | null = null;
    const invAny = invoice as {
        parent?: {
            type?: string;
            subscription_details?: { subscription?: string | { id?: string } | null } | null;
        } | null;
        subscription?: string | { id?: string } | null;
    };
    if (
        invAny.parent?.type === "subscription_details" &&
        invAny.parent?.subscription_details?.subscription
    ) {
        const subRef = invAny.parent.subscription_details.subscription;
        subscriptionId = typeof subRef === "string" ? subRef : subRef.id ?? null;
    }
    if (!subscriptionId && invAny.subscription) {
        const legacySub = invAny.subscription;
        subscriptionId = typeof legacySub === "string" ? legacySub : legacySub.id ?? null;
    }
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
        // Do not use stripeLastCheckoutSessionId to re-establish ownership after cancellation/unbind.
        if (!user.stripePendingCheckoutSessionId) {
            return;
        }
        try {
            const sessions = await stripe.checkout.sessions.list({ subscription: subscriptionId, limit: 10 });
            const hasMatch = sessions.data.some(
                (s) => s.id && s.id === user.stripePendingCheckoutSessionId,
            );
            if (!hasMatch) {
                return;
            }
        } catch {
            throw new Error("Unable to verify checkout session for unbound subscription invoice; retry later.");
        }
        // Pending checkout is verified for this subscription but subscription not yet bound on user.
        // Do not acknowledge as processed; allow retry after checkout.session.completed binds it.
        throw new Error("Subscription not yet bound to user; retry after checkout.session.completed.");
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
        if (user.plan !== "pro") sync.plan = "pro";
        // Only apply if still current (atomic guard not necessary here but be safe)
        await usersCol.updateOne(
            {
                _id: userObjectId,
                stripeSubscriptionId: subscriptionId,
            },
            { $set: sync },
        );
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
            if (user.plan !== "pro") sync2.plan = "pro";
            if (Object.keys(sync2).length > 0) {
                await usersCol.updateOne(
                    {
                        _id: userObjectId,
                        stripeSubscriptionId: subscriptionId,
                    },
                    { $set: sync2 },
                );
            }
            return;
        }
        throw err;
    }

    const finalSync: Record<string, unknown> = { plan: "pro", stripeSubscriptionId: subscriptionId };
    const subCustomerIdFinal = typeof subscription.customer === "string" ? subscription.customer : subscription.customer?.id;
    if (subCustomerIdFinal) finalSync.stripeCustomerId = subCustomerIdFinal;
    await usersCol.updateOne(
        {
            _id: userObjectId,
            stripeSubscriptionId: subscriptionId,
        },
        { $set: finalSync },
    );
}

async function handleInvoicePaymentFailed(_stripe: Stripe, event: Stripe.Event): Promise<void> {
    const invoice = event.data.object as Stripe.Invoice;
    // Do not create successful payment records. Optionally could sync status, but avoid inventing policy.
    // For now, no DB changes to user plan/payment records.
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

    if (status === "active" || status === "trialing") {
        await usersCol.updateOne(baseFilter, { $set: { plan: "pro" } });
        return;
    }
    if (status === "past_due") {
        // Keep access during Stripe retry window; do not downgrade immediately.
        await usersCol.updateOne(baseFilter, { $set: {} });
        return;
    }
    if (status === "canceled" || status === "unpaid" || status === "incomplete_expired") {
        await usersCol.updateOne(baseFilter, { $set: { plan: "free" }, $unset: { stripeSubscriptionId: "" } });
        return;
    }
    // For other statuses (e.g. incomplete, paused) be conservative: do not change plan.
    await usersCol.updateOne(baseFilter, { $set: {} });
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
        { $set: { plan: "free" }, $unset: { stripeSubscriptionId: "" } },
    );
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
