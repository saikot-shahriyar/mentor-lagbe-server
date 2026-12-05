# MentorLagbe Server

Backend API for **MentorLagbe**, a smart tuition and mentorship platform that connects students with verified tutors in Bangladesh.

The server handles authentication, tuition listings, applications, Stripe subscriptions, and platform statistics. The frontend lives in a separate repository (`MentorLagbe-client`).

## Tech Stack

- **Runtime:** Node.js
- **Framework:** Express 5
- **Language:** TypeScript
- **Database:** MongoDB (Native Driver, no Mongoose)
- **Authentication:** BetterAuth with the MongoDB adapter, plus JWT for API authorization
- **Validation:** Zod
- **Payments:** Stripe Checkout + webhooks
- **Image uploads:** ImgBB
- **Dev runner:** tsx
