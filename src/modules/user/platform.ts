import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../../config/database';
import { ValidationError } from '../../utils/errors';
import { noContent } from '../../utils/response';
import { firstIssueMessage } from '../../utils/validation';
import { configureRawQuerySchema } from '../../utils/rawDatabaseSchema';

export const platformSchema = z.object({ platform: z.enum(['ANDROID', 'IOS']) }).strict();

export async function recordUserPlatform(userId: string, platform: 'ANDROID' | 'IOS') {
  await prisma.$transaction(async tx => {
    await configureRawQuerySchema(tx);
    // One atomic upsert preserves first detection and throttles repeated writes on the server clock.
    await tx.$executeRaw`
      INSERT INTO user_platform_observations ("userId", platform, "firstSeenAt", "lastSeenAt")
      VALUES (${userId}, ${platform}::"MobilePlatform", NOW(), NOW())
      ON CONFLICT ("userId", platform) DO UPDATE SET "lastSeenAt" = EXCLUDED."lastSeenAt"
      WHERE user_platform_observations."lastSeenAt" <= NOW() - INTERVAL '24 hours'`;
  });
}

export async function userPlatformController(req: Request, res: Response, next: NextFunction) {
  try {
    const parsed = platformSchema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError(firstIssueMessage(parsed.error));
    await recordUserPlatform(req.user!.id, parsed.data.platform);
    noContent(res);
  } catch (error) { next(error); }
}
