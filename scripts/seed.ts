import "dotenv/config";

import { createHash, randomBytes } from "node:crypto";
import { setServers } from "node:dns";
import { ObjectId } from "mongodb";

import type { Db } from "mongodb";

/**
 * MentorLagbe seed script.
 *
 * This script is intentionally idempotent:
 * - Tutors are looked up by email and reused when they already exist.
 * - Tuition listings use a deterministic `_id` derived from a stable seed key,
 *   so repeated runs update the same documents instead of inserting duplicates.
 *
 * It never deletes existing data and never inserts BetterAuth user documents
 * directly. New Tutor accounts are created through `auth.api.signUpEmail()`.
 */

const SEED_EMAIL_DOMAIN = "seed.mentorlagbe.dev";
const FREE_TUTOR_TUITION_LIMIT = 2;
const MINIMUM_SEED_PASSWORD_LENGTH = 8;
const MINIMUM_TUITION_COUNT = 12;

type SeedPlan = "free" | "pro";
type TuitionMode = "Online" | "Offline";

interface SeedTutor {
    name: string;
    email: string;
    phone: string;
    bio: string;
    image: string;
    plan: SeedPlan;
}

interface SeedTuition {
    key: string;
    title: string;
    subject: string;
    classLevel: string;
    mode: TuitionMode;
    location: string;
    monthlyFee: number;
    daysPerWeek: number;
    bannerImage: string;
    description: string;
    tutorEmail: string;
    createdAt: string;
}

interface SeedUserDocument {
    name?: string;
    email: string;
    role?: string;
    plan?: string;
}

interface SeedAccountDocument {
    userId?: ObjectId | string;
    providerId?: string;
}

interface SeedTuitionDocument {
    _id: ObjectId;
    title: string;
    subject: string;
    classLevel: string;
    mode: TuitionMode;
    location: string;
    monthlyFee: number;
    daysPerWeek: number;
    bannerImage: string;
    description: string;
    tutorName: string;
    tutorEmail: string;
    approvalStatus: "approved";
    isActive: boolean;
    createdAt: Date;
}

interface TutorSeedResult {
    name: string;
    email: string;
    plan: SeedPlan;
    created: boolean;
}

interface TuitionSeedSummary {
    created: number;
    updated: number;
    unchanged: number;
}

type AuthModule = typeof import("../src/lib/auth.js");
type AuthInstance = AuthModule["auth"];
type SeedEnv = (typeof import("../src/config/env.js"))["env"];

const REQUIRED_SUBJECTS = [
    "Mathematics",
    "Physics",
    "Chemistry",
    "Biology",
    "English",
    "Programming",
    "IELTS",
] as const;

const REQUIRED_CLASS_LEVELS = [
    "Class 8",
    "Class 9",
    "Class 10",
    "SSC",
    "HSC",
    "O Level",
    "University",
] as const;

const REQUIRED_LOCATIONS = [
    "Dhanmondi, Dhaka",
    "Mirpur, Dhaka",
    "Uttara, Dhaka",
    "Banani, Dhaka",
    "Mohammadpur, Dhaka",
    "Chattogram",
    "Sylhet",
    "Online",
] as const;

const SEED_TUTORS: readonly SeedTutor[] = [
    {
        name: "Rafiul Hasan",
        email: `rafiul.hasan@${SEED_EMAIL_DOMAIN}`,
        phone: "+8801712345678",
        bio: "BUET graduate with 6+ years of experience teaching Mathematics and Physics for SSC, HSC, and university admission tests.",
        image: "https://images.unsplash.com/photo-1507003211169-0a1dd7228f2d?auto=format&fit=crop&w=200&h=200&q=80",
        plan: "pro",
    },
    {
        name: "Nusrat Jahan",
        email: `nusrat.jahan@${SEED_EMAIL_DOMAIN}`,
        phone: "+8801812345679",
        bio: "Biology graduate from the University of Dhaka. I help students build strong concepts in Biology and confident English communication.",
        image: "https://images.unsplash.com/photo-1494790108377-be9c29b29330?auto=format&fit=crop&w=200&h=200&q=80",
        plan: "pro",
    },
    {
        name: "Tanvir Ahmed",
        email: `tanvir.ahmed@${SEED_EMAIL_DOMAIN}`,
        phone: "+8801912345680",
        bio: "Software engineer and part-time instructor. I teach Python, data structures, and problem solving with a hands-on, project-based approach.",
        image: "https://images.unsplash.com/photo-1500648767791-00dcc994a43e?auto=format&fit=crop&w=200&h=200&q=80",
        plan: "free",
    },
    {
        name: "Sadia Islam",
        email: `sadia.islam@${SEED_EMAIL_DOMAIN}`,
        phone: "+8801612345681",
        bio: "Certified IELTS instructor with a band 8.5. I coach learners in Academic and General Training with focused speaking and writing practice.",
        image: "https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&w=200&h=200&q=80",
        plan: "free",
    },
];

const SEED_TUITIONS: readonly SeedTuition[] = [
    {
        key: "mathematics-class-10-dhanmondi",
        title: "Mathematics for Class 10 — Algebra & Geometry",
        subject: "Mathematics",
        classLevel: "Class 10",
        mode: "Offline",
        location: "Dhanmondi, Dhaka",
        monthlyFee: 6000,
        daysPerWeek: 4,
        bannerImage:
            "https://images.unsplash.com/photo-1509228468518-180dd4864904?auto=format&fit=crop&w=1200&h=630&q=80",
        description:
            "A structured Class 10 Mathematics course covering algebra, geometry, and exam-style problem solving. Each week includes concept lessons, guided practice, and a short assessment so students can track their progress.",
        tutorEmail: `rafiul.hasan@${SEED_EMAIL_DOMAIN}`,
        createdAt: "2026-11-28T09:15:00.000Z",
    },
    {
        key: "physics-ssc-mirpur",
        title: "Physics for SSC — Concept-First Preparation",
        subject: "Physics",
        classLevel: "SSC",
        mode: "Offline",
        location: "Mirpur, Dhaka",
        monthlyFee: 7000,
        daysPerWeek: 4,
        bannerImage:
            "https://images.unsplash.com/photo-1636466497217-26a8cbeaf0aa?auto=format&fit=crop&w=1200&h=630&q=80",
        description:
            "Build a solid foundation in SSC Physics through clear explanations, derivations, and numerical problem practice. Special attention is given to the chapters students find most challenging before the board exam.",
        tutorEmail: `rafiul.hasan@${SEED_EMAIL_DOMAIN}`,
        createdAt: "2026-11-26T10:30:00.000Z",
    },
    {
        key: "chemistry-hsc-mohammadpur",
        title: "Chemistry for HSC — Organic & Inorganic Made Simple",
        subject: "Chemistry",
        classLevel: "HSC",
        mode: "Offline",
        location: "Mohammadpur, Dhaka",
        monthlyFee: 8000,
        daysPerWeek: 3,
        bannerImage:
            "https://images.unsplash.com/photo-1532187863486-abf9dbad1b69?auto=format&fit=crop&w=1200&h=630&q=80",
        description:
            "A complete HSC Chemistry program covering organic, inorganic, and physical chemistry. Lessons focus on reaction mechanisms, memory techniques, and regular board-standard written practice.",
        tutorEmail: `rafiul.hasan@${SEED_EMAIL_DOMAIN}`,
        createdAt: "2026-11-24T16:00:00.000Z",
    },
    {
        key: "ielts-university-online",
        title: "IELTS Academic Preparation — Band 7+ Strategy",
        subject: "IELTS",
        classLevel: "University",
        mode: "Online",
        location: "Online",
        monthlyFee: 9000,
        daysPerWeek: 3,
        bannerImage:
            "https://images.unsplash.com/photo-1434030216411-0b793f4b4173?auto=format&fit=crop&w=1200&h=630&q=80",
        description:
            "Targeted IELTS Academic coaching for university students and professionals aiming for Band 7 or above. The course includes weekly mock tests, detailed feedback, and proven strategies for all four modules.",
        tutorEmail: `rafiul.hasan@${SEED_EMAIL_DOMAIN}`,
        createdAt: "2026-11-22T07:45:00.000Z",
    },
    {
        key: "mathematics-university-sylhet",
        title: "University Mathematics — Calculus & Linear Algebra",
        subject: "Mathematics",
        classLevel: "University",
        mode: "Offline",
        location: "Sylhet",
        monthlyFee: 12000,
        daysPerWeek: 3,
        bannerImage:
            "https://images.unsplash.com/photo-1606761568499-6d2451b23c66?auto=format&fit=crop&w=1200&h=630&q=80",
        description:
            "University-level support in calculus, linear algebra, and differential equations. Sessions are built around your course syllabus, with worked examples, assignment guidance, and exam preparation.",
        tutorEmail: `rafiul.hasan@${SEED_EMAIL_DOMAIN}`,
        createdAt: "2026-11-20T18:20:00.000Z",
    },
    {
        key: "biology-class-9-online",
        title: "Biology for Class 9 — Chapter-Wise Fundamentals",
        subject: "Biology",
        classLevel: "Class 9",
        mode: "Online",
        location: "Online",
        monthlyFee: 4500,
        daysPerWeek: 3,
        bannerImage:
            "https://images.unsplash.com/photo-1530026405186-ed1f139313f8?auto=format&fit=crop&w=1200&h=630&q=80",
        description:
            "Chapter-wise Biology lessons for Class 9 students, explained with diagrams and real-life examples. Regular quizzes and revision notes help students stay confident throughout the school year.",
        tutorEmail: `nusrat.jahan@${SEED_EMAIL_DOMAIN}`,
        createdAt: "2026-11-18T08:00:00.000Z",
    },
    {
        key: "biology-hsc-chattogram",
        title: "Biology for HSC — Medical Admission Focus",
        subject: "Biology",
        classLevel: "HSC",
        mode: "Offline",
        location: "Chattogram",
        monthlyFee: 7500,
        daysPerWeek: 4,
        bannerImage:
            "https://images.unsplash.com/photo-1576086213369-97a306d36557?auto=format&fit=crop&w=1200&h=630&q=80",
        description:
            "An exam-focused HSC Biology course designed for students preparing for medical and university admission tests. Covers the full syllabus with MCQ drills, written practice, and chapter revision.",
        tutorEmail: `nusrat.jahan@${SEED_EMAIL_DOMAIN}`,
        createdAt: "2026-11-16T15:30:00.000Z",
    },
    {
        key: "english-class-8-uttara",
        title: "English for Class 8 — Grammar & Writing Skills",
        subject: "English",
        classLevel: "Class 8",
        mode: "Offline",
        location: "Uttara, Dhaka",
        monthlyFee: 4000,
        daysPerWeek: 3,
        bannerImage:
            "https://images.unsplash.com/photo-1495446815901-a7297e633e8d?auto=format&fit=crop&w=1200&h=630&q=80",
        description:
            "A friendly Class 8 English program that strengthens grammar, vocabulary, and paragraph writing. Lessons include reading practice and regular feedback on written work.",
        tutorEmail: `nusrat.jahan@${SEED_EMAIL_DOMAIN}`,
        createdAt: "2026-11-14T11:10:00.000Z",
    },
    {
        key: "english-ssc-online",
        title: "English for SSC — Exam-Focused Practice",
        subject: "English",
        classLevel: "SSC",
        mode: "Online",
        location: "Online",
        monthlyFee: 5000,
        daysPerWeek: 3,
        bannerImage:
            "https://images.unsplash.com/photo-1456513080510-7bf3a84b82f8?auto=format&fit=crop&w=1200&h=630&q=80",
        description:
            "Prepare for SSC English with focused practice on grammar, comprehension, and composition. Weekly model tests and personalised feedback help students improve accuracy and confidence.",
        tutorEmail: `nusrat.jahan@${SEED_EMAIL_DOMAIN}`,
        createdAt: "2026-11-12T09:40:00.000Z",
    },
    {
        key: "programming-hsc-online",
        title: "Programming for HSC — Python from Scratch",
        subject: "Programming",
        classLevel: "HSC",
        mode: "Online",
        location: "Online",
        monthlyFee: 10000,
        daysPerWeek: 4,
        bannerImage:
            "https://images.unsplash.com/photo-1461749280684-dccba630e2f6?auto=format&fit=crop&w=1200&h=630&q=80",
        description:
            "Learn Python programming from the ground up with a project-based approach. The course covers variables, loops, functions, and problem solving, with weekly coding assignments and code reviews.",
        tutorEmail: `tanvir.ahmed@${SEED_EMAIL_DOMAIN}`,
        createdAt: "2026-11-10T19:00:00.000Z",
    },
    {
        key: "programming-university-online",
        title: "University Programming — Data Structures & Algorithms",
        subject: "Programming",
        classLevel: "University",
        mode: "Online",
        location: "Online",
        monthlyFee: 15000,
        daysPerWeek: 5,
        bannerImage:
            "https://images.unsplash.com/photo-1516321318423-f06f85e504b3?auto=format&fit=crop&w=1200&h=630&q=80",
        description:
            "A practical data structures and algorithms course for university students. Topics include arrays, linked lists, trees, graphs, sorting, and dynamic programming, reinforced with hands-on coding sessions.",
        tutorEmail: `tanvir.ahmed@${SEED_EMAIL_DOMAIN}`,
        createdAt: "2026-11-08T20:15:00.000Z",
    },
    {
        key: "ielts-o-level-banani",
        title: "IELTS Preparation — Speaking & Writing Masterclass",
        subject: "IELTS",
        classLevel: "O Level",
        mode: "Offline",
        location: "Banani, Dhaka",
        monthlyFee: 8500,
        daysPerWeek: 3,
        bannerImage:
            "https://images.unsplash.com/photo-1524995997946-a1c2e315a42f?auto=format&fit=crop&w=1200&h=630&q=80",
        description:
            "A focused IELTS masterclass for O Level students, with special emphasis on speaking fluency and writing structure. Includes mock interviews, model answers, and individual feedback every week.",
        tutorEmail: `sadia.islam@${SEED_EMAIL_DOMAIN}`,
        createdAt: "2026-11-06T13:25:00.000Z",
    },
];

function logStep(message: string): void {
    console.log(`[seed] ${message}`);
}

function logDetail(message: string): void {
    console.log(`[seed]   ${message}`);
}

function describeError(error: unknown): string {
    if (error instanceof Error) {
        return error.message;
    }
    if (typeof error === "string") {
        return error;
    }
    return "Unknown error";
}

/**
 * The shared env schema validates variables that the seed script does not use
 * (for example JWT_SECRET). Provide safe, non-production defaults so a local
 * seed run is not blocked by unrelated configuration. Nothing here is used to
 * sign tokens or to weaken production behaviour.
 */
function applySeedEnvironmentDefaults(): void {
    if (!process.env.NODE_ENV) {
        process.env.NODE_ENV = "development";
        logDetail(
            "NODE_ENV was not set; assuming development. Set NODE_ENV=production before seeding a production database so the production guard applies.",
        );
    }

    if (!process.env.JWT_SECRET && process.env.NODE_ENV !== "production") {
        process.env.JWT_SECRET = randomBytes(32).toString("hex");
        logDetail(
            "JWT_SECRET was not set; using an ephemeral value for this seed run (it is not used by the seed).",
        );
    }
}

function assertProductionSafety(env: SeedEnv): void {
    const isProduction = env.NODE_ENV === "production";
    const productionOptIn = env.SEED_ALLOW_PRODUCTION === "true";

    if (isProduction && !productionOptIn) {
        throw new Error(
            "Refusing to seed a production database. Set SEED_ALLOW_PRODUCTION=true only if you deliberately intend to seed production.",
        );
    }

    if (isProduction) {
        logDetail("Production seeding explicitly enabled via SEED_ALLOW_PRODUCTION=true.");
    }
}

function requireSeedPassword(password: string | undefined): string {
    if (!password || password.trim().length === 0) {
        throw new Error(
            "SEED_USER_PASSWORD is missing. Add it to your .env file before running the seed script.",
        );
    }

    if (password.length < MINIMUM_SEED_PASSWORD_LENGTH) {
        throw new Error(
            `SEED_USER_PASSWORD must be at least ${MINIMUM_SEED_PASSWORD_LENGTH} characters long.`,
        );
    }

    return password;
}

function createDeterministicObjectId(seedKey: string): ObjectId {
    const hex = createHash("sha256").update(seedKey).digest("hex").slice(0, 24);
    return new ObjectId(hex);
}

function assertSeedDataIsValid(): void {
    const tutorEmails = new Set<string>();
    const tuitionKeys = new Set<string>();
    const tuitionsPerTutor = new Map<string, number>();

    for (const tutor of SEED_TUTORS) {
        if (!tutor.email.endsWith(`@${SEED_EMAIL_DOMAIN}`)) {
            throw new Error(`Seed tutor ${tutor.email} must use the @${SEED_EMAIL_DOMAIN} domain.`);
        }
        if (tutorEmails.has(tutor.email)) {
            throw new Error(`Duplicate seed tutor email: ${tutor.email}`);
        }
        if (tutor.plan !== "free" && tutor.plan !== "pro") {
            throw new Error(`Invalid plan for ${tutor.email}: ${tutor.plan}`);
        }
        tutorEmails.add(tutor.email);
    }

    if (SEED_TUITIONS.length < MINIMUM_TUITION_COUNT) {
        throw new Error(
            `The seed must define at least ${MINIMUM_TUITION_COUNT} tuition listings.`,
        );
    }

    for (const tuition of SEED_TUITIONS) {
        if (tuitionKeys.has(tuition.key)) {
            throw new Error(`Duplicate tuition seed key: ${tuition.key}`);
        }
        tuitionKeys.add(tuition.key);

        if (!tutorEmails.has(tuition.tutorEmail)) {
            throw new Error(
                `Tuition "${tuition.title}" references unknown tutor ${tuition.tutorEmail}.`,
            );
        }
        if (tuition.mode !== "Online" && tuition.mode !== "Offline") {
            throw new Error(`Invalid mode for "${tuition.title}": ${tuition.mode}`);
        }
        if (!Number.isInteger(tuition.monthlyFee) || tuition.monthlyFee <= 0) {
            throw new Error(`Invalid monthly fee for "${tuition.title}".`);
        }
        if (tuition.daysPerWeek < 3 || tuition.daysPerWeek > 5) {
            throw new Error(`Days per week must be between 3 and 5 for "${tuition.title}".`);
        }
        if (!Number.isFinite(new Date(tuition.createdAt).getTime())) {
            throw new Error(`Invalid createdAt value for "${tuition.title}".`);
        }
        if (!tuition.bannerImage.startsWith("https://")) {
            throw new Error(`Banner image must use HTTPS for "${tuition.title}".`);
        }

        tuitionsPerTutor.set(
            tuition.tutorEmail,
            (tuitionsPerTutor.get(tuition.tutorEmail) ?? 0) + 1,
        );
    }

    for (const tutor of SEED_TUTORS) {
        const count = tuitionsPerTutor.get(tutor.email) ?? 0;
        if (count === 0) {
            throw new Error(`Seed tutor ${tutor.email} does not own any tuition listing.`);
        }
        if (tutor.plan === "free" && count > FREE_TUTOR_TUITION_LIMIT) {
            throw new Error(
                `Free tutor ${tutor.email} owns ${count} listings, which exceeds the limit of ${FREE_TUTOR_TUITION_LIMIT}.`,
            );
        }
    }

    for (const subject of REQUIRED_SUBJECTS) {
        if (!SEED_TUITIONS.some((tuition) => tuition.subject === subject)) {
            throw new Error(`Missing required subject in seed data: ${subject}`);
        }
    }
    for (const classLevel of REQUIRED_CLASS_LEVELS) {
        if (!SEED_TUITIONS.some((tuition) => tuition.classLevel === classLevel)) {
            throw new Error(`Missing required class level in seed data: ${classLevel}`);
        }
    }
    for (const location of REQUIRED_LOCATIONS) {
        if (!SEED_TUITIONS.some((tuition) => tuition.location === location)) {
            throw new Error(`Missing required location in seed data: ${location}`);
        }
    }
}

function buildTuitionDocument(
    tuition: SeedTuition,
    tutorName: string,
    tutorEmail: string,
): SeedTuitionDocument {
    return {
        _id: createDeterministicObjectId(`mentorlagbe:tuition:${tuition.key}`),
        title: tuition.title,
        subject: tuition.subject,
        classLevel: tuition.classLevel,
        mode: tuition.mode,
        location: tuition.location,
        monthlyFee: tuition.monthlyFee,
        daysPerWeek: tuition.daysPerWeek,
        bannerImage: tuition.bannerImage,
        description: tuition.description,
        tutorName,
        tutorEmail,
        approvalStatus: "approved",
        isActive: true,
        createdAt: new Date(tuition.createdAt),
    };
}

async function ensureTutorAccounts(
    db: Db,
    auth: AuthInstance,
    seedPassword: string,
): Promise<TutorSeedResult[]> {
    const users = db.collection<SeedUserDocument>("users");
    const accounts = db.collection<SeedAccountDocument>("account");
    const results: TutorSeedResult[] = [];

    logStep("Checking existing Tutor accounts...");

    const existingEmails = new Set<string>();
    for (const tutor of SEED_TUTORS) {
        const existing = await users.findOne({ email: tutor.email });
        if (!existing) {
            continue;
        }
        if (existing.role !== "tutor") {
            throw new Error(
                `Seed email ${tutor.email} already belongs to a ${existing.role ?? "unknown"} account. Refusing to change its role.`,
            );
        }
        existingEmails.add(tutor.email);
        logDetail(`reusing existing Tutor: ${tutor.email}`);
    }

    const createdEmails = new Set<string>();

    const missingTutors = SEED_TUTORS.filter((tutor) => !existingEmails.has(tutor.email));

    if (missingTutors.length > 0) {
        logStep(`Creating ${missingTutors.length} missing Tutor account(s)...`);
    } else {
        logStep("No missing Tutor accounts; all seed Tutors already exist.");
    }

    for (const tutor of missingTutors) {
        let signUpResult: Awaited<ReturnType<AuthInstance["api"]["signUpEmail"]>>;

        try {
            signUpResult = await auth.api.signUpEmail({
                body: {
                    name: tutor.name,
                    email: tutor.email,
                    password: seedPassword,
                    role: "tutor",
                    phone: tutor.phone,
                    bio: tutor.bio,
                    image: tutor.image,
                },
            });
        } catch (error) {
            throw new Error(
                `BetterAuth signup failed for ${tutor.email}: ${describeError(error)}`,
            );
        }

        const userId = signUpResult.user?.id;
        if (!userId) {
            throw new Error(`BetterAuth did not return a user id for ${tutor.email}.`);
        }

        const createdUser = await users.findOne({ email: tutor.email });
        if (!createdUser) {
            throw new Error(
                `BetterAuth reported success but the user document for ${tutor.email} was not found.`,
            );
        }
        if (createdUser.role !== "tutor") {
            throw new Error(
                `BetterAuth created ${tutor.email} with role "${createdUser.role ?? "unknown"}" instead of "tutor".`,
            );
        }

        const credentialAccount = await accounts.findOne({
            providerId: "credential",
            $or: [{ userId: new ObjectId(userId) }, { userId }],
        });
        if (!credentialAccount) {
            throw new Error(
                `The credential account for ${tutor.email} was not created by BetterAuth.`,
            );
        }

        logDetail(`created Tutor: ${tutor.email}`);
        createdEmails.add(tutor.email);
    }

    logStep("Applying Tutor subscription plans...");

    for (const tutor of SEED_TUTORS) {
        const existing = await users.findOne({ email: tutor.email, role: "tutor" });
        if (!existing) {
            throw new Error(`Seed Tutor ${tutor.email} is missing after account setup.`);
        }

        const planUpdated = existing.plan !== tutor.plan;
        if (planUpdated) {
            const updateResult = await users.updateOne(
                { email: tutor.email, role: "tutor" },
                { $set: { plan: tutor.plan } },
            );
            if (updateResult.matchedCount !== 1) {
                throw new Error(`Failed to update the plan for ${tutor.email}.`);
            }
        }

        logDetail(
            `plan for ${tutor.email}: ${tutor.plan}${planUpdated ? " (updated)" : " (unchanged)"}`,
        );

        results.push({
            name: existing.name ?? tutor.name,
            email: tutor.email,
            plan: tutor.plan,
            created: createdEmails.has(tutor.email),
        });
    }

    return results;
}

async function seedTuitionListings(
    db: Db,
    tutors: readonly TutorSeedResult[],
): Promise<TuitionSeedSummary> {
    const tutorByEmail = new Map(tutors.map((tutor) => [tutor.email, tutor]));
    const collection = db.collection<SeedTuitionDocument>("tuitions");

    logStep("Preparing tuition listings...");

    const documents = SEED_TUITIONS.map((tuition) => {
        const tutor = tutorByEmail.get(tuition.tutorEmail);
        if (!tutor) {
            throw new Error(`Cannot prepare "${tuition.title}": tutor ${tuition.tutorEmail} was not seeded.`);
        }
        return buildTuitionDocument(tuition, tutor.name, tutor.email);
    });

    logStep("Inserting/updating tuition listings...");

    const summary: TuitionSeedSummary = { created: 0, updated: 0, unchanged: 0 };

    for (const document of documents) {
        const { _id, ...fields } = document;

        const result = await collection.updateOne(
            { _id },
            { $set: fields },
            { upsert: true },
        );

        if (result.upsertedCount > 0) {
            summary.created += 1;
            logDetail(`created: ${document.title}`);
        } else if (result.modifiedCount > 0) {
            summary.updated += 1;
            logDetail(`updated: ${document.title}`);
        } else {
            summary.unchanged += 1;
            logDetail(`unchanged: ${document.title}`);
        }
    }

    logStep("Verifying seeded tuition listings...");

    const expectedIds = documents.map((document) => document._id);
    const verifiedCount = await collection.countDocuments({
        _id: { $in: expectedIds },
        approvalStatus: "approved",
        isActive: true,
    });

    if (verifiedCount !== expectedIds.length) {
        throw new Error(
            `Verification failed: expected ${expectedIds.length} approved and active seed listings, found ${verifiedCount}.`,
        );
    }

    return summary;
}

async function run(): Promise<void> {
    logStep("Starting MentorLagbe seed process...");

    applySeedEnvironmentDefaults();

    const { env } = await import("../src/config/env.js");
    logStep(`Environment: ${env.NODE_ENV}`);

    // Match the server's MongoDB Atlas SRV resolution behaviour. This must run
    // before the database module is imported or a connection is attempted.
    if (env.USE_CUSTOM_DNS === "true") {
        setServers(["8.8.8.8", "8.8.4.4"]);
        logDetail("Custom DNS configured: Google Public DNS");
    }

    assertProductionSafety(env);

    const seedPassword = requireSeedPassword(env.SEED_USER_PASSWORD);

    assertSeedDataIsValid();

    const { auth } = await import("../src/lib/auth.js");
    const { connectDB, mongoClient } = await import("../src/config/db.js");

    try {
        logStep("Connecting to MongoDB...");
        const db = await connectDB();

        const tutors = await ensureTutorAccounts(db, auth, seedPassword);
        const tuitionSummary = await seedTuitionListings(db, tutors);

        const tutorsCreated = tutors.filter((tutor) => tutor.created).length;
        const tutorsReused = tutors.length - tutorsCreated;

        logStep("Seed process completed successfully.");
        logStep(
            `Total Tutors: ${tutors.length} (created: ${tutorsCreated}, reused: ${tutorsReused})`,
        );
        logStep(
            `Total tuition listings: ${SEED_TUITIONS.length} (created: ${tuitionSummary.created}, updated: ${tuitionSummary.updated}, unchanged: ${tuitionSummary.unchanged})`,
        );
    } finally {
        await mongoClient.close();
        logStep("MongoDB connection closed.");
    }
}

run().catch((error: unknown) => {
    console.error(`\n[seed] Seed process failed: ${describeError(error)}`);
    process.exitCode = 1;
});
