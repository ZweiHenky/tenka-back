CREATE TYPE "MobilePlatform" AS ENUM ('ANDROID', 'IOS');

CREATE TABLE "user_platform_observations" (
    "userId" TEXT NOT NULL,
    "platform" "MobilePlatform" NOT NULL,
    "firstSeenAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "user_platform_observations_pkey" PRIMARY KEY ("userId", "platform"),
    CONSTRAINT "user_platform_observations_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "user_platform_observations_seen_order" CHECK ("lastSeenAt" >= "firstSeenAt")
);
