import { findFacilityAvailability, parseWorkerPool, validAvailabilityCriteria, validateAvailabilitySelection } from './services/facilityAvailability.js';
import { permitsLoginPortal } from './services/loginPortal.js';
import {siteMicrosoftRouter} from './services/microsoftAdminRoutes.js';
import {checkMicrosoftSession} from './services/microsoftRuntime.js';
import 'dotenv/config';
import express from 'express';
import type { Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { z } from 'zod';
import {
  PrismaClient,
  ClinicianRole,
  ShiftType,
  ShiftStatus,
  RequestStatus,
  UserRole,
  NotificationType,
} from '@prisma/client';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { promises as fsPromises } from 'fs';
import http2 from 'http2';
import os from 'os';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { fileURLToPath } from 'url';
import sharp from 'sharp';

import {
  hashPassword,
  verifyPassword,
  signAuthToken,
  setAuthCookie,
  clearAuthCookie,
} from './auth.js';

import { requireAuth, requireRole, type AuthedRequest } from './middleware/auth.js';
import { sendEmail, sendEmailWithAttachment } from './services/email.js';
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { SignJWT, importPKCS8 } from 'jose';
import archiver from 'archiver';
import { getOneDriveInfo, listOneDriveRootChildren, downloadOneDriveFileBuffer, deleteOneDriveDocumentItems, deleteOneDriveFolderByPath, downloadSharedOneDriveFileBuffer, downloadOneDriveFileByPath } from './services/onedrive.js';
import { uploadFileToCandidateFolder, uploadBufferToCandidatePackageFolder, uploadBufferToCandidateAgreementFolder, uploadBufferToCandidateAchFolder } from './services/onedrive.js';
import { createSignedIca, createUnsignedIca, ICA_CONSENT_TEXT, ICA_TEMPLATE_VERSION, sha256 } from './services/icaAgreement.js';
import { parseScheduleWorkbookOffThread } from './services/scheduleWorkbook.js';
import { createAchAuthorizationPdf } from './services/achFormPdf.js';
import {
  createOtpAuthUri,
  createQrDataUrl,
  decryptTotpSecret,
  encryptTotpSecret,
  findRecoveryCodeHash,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  signMfaChallenge,
  verifyMfaChallenge,
  verifyTotp,
} from './mfa.js';

const app = express();
const port = Number(process.env.PORT || 4001);
const execFileAsync = promisify(execFile);

const connectionString =
  process.env.DATABASE_URL ||
  'postgresql://postgres:postgres@localhost:5432/wezen_staffing';

const pool = new Pool({ connectionString });
const adapter = new PrismaPg(pool);

async function generateWorkerCode() {
  return `WZN-${Date.now()}`;
}
const prisma = new PrismaClient({ adapter });

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const uploadsDir = path.resolve(__dirname, '../uploads');

if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    cb(null, uploadsDir);
  },
  filename: (_req, file, cb) => {
    const safeName = file.originalname.replace(/\s+/g, '-').replace(/[^a-zA-Z0-9.\-_]/g, '');
    cb(null, `${Date.now()}-${safeName}`);
  },
});

const upload = multer({ storage });
const achUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    cb(null, ['application/pdf', 'image/jpeg', 'image/png'].includes(file.mimetype));
  },
});

export const ACH_AUTHORIZATION_TEXT =
  'I authorize Wezen Staffing to use the banking and Zelle contact information provided above to set up and submit payments owed to me through Wezen Staffing\'s bank ACH portal or Zelle process. I understand that Wezen Staffing does not initiate payments through this website, and that I may revoke or update this authorization by contacting Wezen Staffing.';

const ADMIN_ALERT_EMAIL = process.env.ADMIN_ALERT_EMAIL || '';

async function getFacilityNotificationRecipients(facilityId: string): Promise<string[]> {
  const [admins, staff] = await Promise.all([
    prisma.facilityAdmin.findMany({
      where: { facilityId },
      include: {
        user: {
          select: {
            email: true,
            notificationEmail: true,
            isActive: true,
          },
        },
      },
    }),
    prisma.facilityStaff.findMany({
      where: { facilityId },
      include: {
        user: {
          select: {
            email: true,
            notificationEmail: true,
            isActive: true,
          },
        },
      },
    }),
  ]);

  const recipients = [...admins, ...staff]
    .filter((item) => item.user?.isActive)
    .map((item) => item.user.notificationEmail || item.user.email)
    .filter((email): email is string => Boolean(email));

  return [...new Set(recipients)];
}

async function sendFacilityShiftRequestEmail(requestId: string) {
  try {
    const request = await prisma.shiftRequest.findUnique({
      where: { id: requestId },
      include: {
        shift: {
          include: {
            facility: true,
          },
        },
        professional: {
          include: {
            user: true,
          },
        },
      },
    });

    if (!request) {
      console.warn('sendFacilityShiftRequestEmail: request not found', requestId);
      return;
    }

    const recipients = await getFacilityNotificationRecipients(request.shift.facilityId);

    if (!recipients.length) {
      console.warn(
        'sendFacilityShiftRequestEmail: no facility notification recipients found',
        request.shift.facilityId
      );
      return;
    }

    const workerName =
      `${request.professional.user.firstName || ''} ${request.professional.user.lastName || ''}`.trim() ||
      request.professional.user.email ||
      'Unknown Worker';

    const shiftDate = new Date(request.shift.date).toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    });

    await sendEmail({
      to: recipients.join(','),
      subject: `New shift request from ${workerName}`,
      html: `
        <h2>New shift request</h2>
        <p><strong>Facility:</strong> ${request.shift.facility.name}</p>
        <p><strong>Worker:</strong> ${workerName}</p>
        <p><strong>Worker Email:</strong> ${request.professional.user.email || 'Not available'}</p>
        <p><strong>Role:</strong> ${request.shift.role}</p>
        <p><strong>Shift Type:</strong> ${request.shift.shiftType}</p>
        <p><strong>Date:</strong> ${shiftDate}</p>
        <p><strong>Time:</strong> ${request.shift.startTimeLabel} - ${request.shift.endTimeLabel}</p>
        <p><strong>Requested At:</strong> ${request.requestedAt.toISOString()}</p>
        <p>Please log in to review this applicant.</p>
      `,
      text: [
        'New shift request',
        `Facility: ${request.shift.facility.name}`,
        `Worker: ${workerName}`,
        `Worker Email: ${request.professional.user.email || 'Not available'}`,
        `Role: ${request.shift.role}`,
        `Shift Type: ${request.shift.shiftType}`,
        `Date: ${shiftDate}`,
        `Time: ${request.shift.startTimeLabel} - ${request.shift.endTimeLabel}`,
        `Requested At: ${request.requestedAt.toISOString()}`,
        'Please log in to review this applicant.',
      ].join('\n'),
    });
  } catch (error) {
    console.error('sendFacilityShiftRequestEmail error:', error);
  }
}

async function sendWorkerShiftApprovedEmail(requestId: string) {
  try {
    const request = await prisma.shiftRequest.findUnique({
      where: { id: requestId },
      include: {
        shift: {
          include: {
            facility: true,
          },
        },
        professional: {
          include: {
            user: true,
          },
        },
      },
    });

    if (!request) {
      console.warn('sendWorkerShiftApprovedEmail: request not found', requestId);
      return;
    }

    const workerEmail = request.professional.user.email;
    if (!workerEmail) {
      console.warn('sendWorkerShiftApprovedEmail: worker email missing', request.professionalId);
      return;
    }

    const workerName =
      `${request.professional.user.firstName || ''} ${request.professional.user.lastName || ''}`.trim() ||
      request.professional.user.email ||
      'Professional';

    const shiftDate = new Date(request.shift.date).toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    });

    await sendEmail({
      to: workerEmail,
      subject: `Shift approved: ${request.shift.facility.name}`,
      html: `
        <h2>Your shift request was approved</h2>
        <p>Hello ${workerName},</p>
        <p>Your shift request has been approved and you are scheduled.</p>
        <p><strong>Facility:</strong> ${request.shift.facility.name}</p>
        <p><strong>Role:</strong> ${request.shift.role}</p>
        <p><strong>Shift Type:</strong> ${request.shift.shiftType}</p>
        <p><strong>Date:</strong> ${shiftDate}</p>
        <p><strong>Time:</strong> ${request.shift.startTimeLabel} - ${request.shift.endTimeLabel}</p>
        <p><strong>Status:</strong> ${request.status}</p>
        <p>Please log in to review the details.</p>
      `,
      text: [
        `Hello ${workerName},`,
        'Your shift request has been approved and you are scheduled.',
        `Facility: ${request.shift.facility.name}`,
        `Role: ${request.shift.role}`,
        `Shift Type: ${request.shift.shiftType}`,
        `Date: ${shiftDate}`,
        `Time: ${request.shift.startTimeLabel} - ${request.shift.endTimeLabel}`,
        `Status: ${request.status}`,
        'Please log in to review the details.',
      ].join('\n'),
    });
  } catch (error) {
    console.error('sendWorkerShiftApprovedEmail error:', error);
  }
}

async function sendFacilityShiftCancelledEmail(shiftId: string) {
  try {
    const shift = await prisma.shift.findUnique({
      where: { id: shiftId },
      include: {
        facility: {
          include: {
            admins: {
              include: {
                user: true,
              },
            },
          },
        },
      },
    });

    if (!shift) {
      console.warn('sendFacilityShiftCancelledEmail: shift not found', shiftId);
      return;
    }

    const recipients = await getFacilityNotificationRecipients(shift.facilityId);

    if (!recipients.length) {
      console.warn(
        'sendFacilityShiftCancelledEmail: no facility notification recipients found',
        shift.facilityId
      );
      return;
    }

    const address = [
      shift.facility.addressLine1,
      shift.facility.addressLine2,
      shift.facility.city,
      shift.facility.state,
      shift.facility.zipCode,
    ]
      .filter(Boolean)
      .join(', ');

    const dateLabel = new Date(shift.date).toLocaleDateString();

    await sendEmail({
      to: recipients.join(','),
      subject: `Shift cancelled: ${shift.role} ${shift.shiftType} on ${dateLabel}`,
      html: `
        <h2>Shift cancelled</h2>
        <p><strong>Facility:</strong> ${shift.facility.name}</p>
        <p><strong>Role:</strong> ${shift.role}</p>
        <p><strong>Shift type:</strong> ${shift.shiftType}</p>
        <p><strong>Date:</strong> ${dateLabel}</p>
        <p><strong>Time:</strong> ${shift.startTimeLabel} - ${shift.endTimeLabel}</p>
        ${address ? `<p><strong>Location:</strong> ${address}</p>` : ''}
        ${
          shift.specialInstructions
            ? `<p><strong>Special instructions:</strong> ${shift.specialInstructions}</p>`
            : ''
        }
        <p>This shift has been cancelled in the Wezen Staffing portal.</p>
      `,
      text: [
        'Shift cancelled',
        `Facility: ${shift.facility.name}`,
        `Role: ${shift.role}`,
        `Shift type: ${shift.shiftType}`,
        `Date: ${dateLabel}`,
        `Time: ${shift.startTimeLabel} - ${shift.endTimeLabel}`,
        address ? `Location: ${address}` : '',
        shift.specialInstructions
          ? `Special instructions: ${shift.specialInstructions}`
          : '',
        'This shift has been cancelled in the Wezen Staffing portal.',
      ]
        .filter(Boolean)
        .join('\n'),
    });
  } catch (error) {
    console.error('sendFacilityShiftCancelledEmail error:', error);
  }
}

async function sendWorkerShiftReminderEmail(requestId: string) {
  try {
    const request = await prisma.shiftRequest.findUnique({
      where: { id: requestId },
      include: {
        shift: {
          include: {
            facility: true,
          },
        },
        professional: {
          include: {
            user: true,
          },
        },
      },
    });

    if (!request) {
      console.warn('sendWorkerShiftReminderEmail: request not found', requestId);
      return;
    }

    const workerEmail = request.professional.user.email;
    if (!workerEmail) {
      console.warn('sendWorkerShiftReminderEmail: worker email missing', request.professionalId);
      return;
    }

    const workerName =
      `${request.professional.user.firstName || ''} ${request.professional.user.lastName || ''}`.trim() ||
      request.professional.user.email ||
      'Professional';

    const address = [
      request.shift.facility.addressLine1,
      request.shift.facility.addressLine2,
      request.shift.facility.city,
      request.shift.facility.state,
      request.shift.facility.zipCode,
    ]
      .filter(Boolean)
      .join(', ');

    const dateLabel = new Date(request.shift.date).toLocaleDateString();

    await sendEmail({
      to: workerEmail,
      subject: `Reminder: upcoming shift at ${request.shift.facility.name}`,
      html: `
        <h2>Upcoming shift reminder</h2>
        <p>Hello ${workerName},</p>
        <p>This is a reminder for your upcoming approved shift.</p>
        <p><strong>Facility:</strong> ${request.shift.facility.name}</p>
        <p><strong>Role:</strong> ${request.shift.role}</p>
        <p><strong>Shift type:</strong> ${request.shift.shiftType}</p>
        <p><strong>Date:</strong> ${dateLabel}</p>
        <p><strong>Time:</strong> ${request.shift.startTimeLabel} - ${request.shift.endTimeLabel}</p>
        ${address ? `<p><strong>Location:</strong> ${address}</p>` : ''}
        ${
          request.shift.specialInstructions
            ? `<p><strong>Special instructions:</strong> ${request.shift.specialInstructions}</p>`
            : ''
        }
        <p>Please arrive on time and contact Wezen Staffing if you have any issue.</p>
      `,
      text: [
        `Hello ${workerName},`,
        'This is a reminder for your upcoming approved shift.',
        `Facility: ${request.shift.facility.name}`,
        `Role: ${request.shift.role}`,
        `Shift type: ${request.shift.shiftType}`,
        `Date: ${dateLabel}`,
        `Time: ${request.shift.startTimeLabel} - ${request.shift.endTimeLabel}`,
        address ? `Location: ${address}` : '',
        request.shift.specialInstructions
          ? `Special instructions: ${request.shift.specialInstructions}`
          : '',
        'Please arrive on time and contact Wezen Staffing if you have any issue.',
      ]
        .filter(Boolean)
        .join('\n'),
    });
  } catch (error) {
    console.error('sendWorkerShiftReminderEmail error:', error);
  }
}

async function sendWorkersShiftCancelledEmail(shiftId: string) {
  try {
    const shift = await prisma.shift.findUnique({
      where: { id: shiftId },
      include: {
        facility: true,
        requests: {
          where: {
            status: 'APPROVED',
          },
          include: {
            professional: {
              include: {
                user: true,
              },
            },
          },
        },
      },
    });

    if (!shift) {
      console.warn('sendWorkersShiftCancelledEmail: shift not found', shiftId);
      return;
    }

    if (!shift.requests.length) {
      console.warn('sendWorkersShiftCancelledEmail: no approved workers for shift', shiftId);
      return;
    }

    const facilityAddress = [
      shift.facility.addressLine1,
      shift.facility.addressLine2,
      shift.facility.city,
      shift.facility.state,
      shift.facility.zipCode,
    ]
      .filter(Boolean)
      .join(', ');

    const dateLabel = new Date(shift.date).toLocaleDateString();

    for (const request of shift.requests) {
      const email = request.professional.user.email;
      if (!email) continue;

      const workerName =
        `${request.professional.user.firstName || ''} ${request.professional.user.lastName || ''}`.trim() ||
        request.professional.user.email ||
        'Professional';

      await sendEmail({
        to: email,
        subject: `Shift cancelled: ${shift.facility.name}`,
        html: `
          <h2>Shift cancelled</h2>
          <p>Hello ${workerName},</p>
          <p>Your approved shift has been cancelled.</p>
          <p><strong>Facility:</strong> ${shift.facility.name}</p>
          <p><strong>Role:</strong> ${shift.role}</p>
          <p><strong>Shift Type:</strong> ${shift.shiftType}</p>
          <p><strong>Date:</strong> ${dateLabel}</p>
          <p><strong>Time:</strong> ${shift.startTimeLabel} - ${shift.endTimeLabel}</p>
          ${facilityAddress ? `<p><strong>Location:</strong> ${facilityAddress}</p>` : ''}
          ${
            shift.specialInstructions
              ? `<p><strong>Special Instructions:</strong> ${shift.specialInstructions}</p>`
              : ''
          }
          <p>Please contact Wezen Staffing if you need assistance.</p>
        `,
        text: [
          `Hello ${workerName},`,
          'Your approved shift has been cancelled.',
          `Facility: ${shift.facility.name}`,
          `Role: ${shift.role}`,
          `Shift Type: ${shift.shiftType}`,
          `Date: ${dateLabel}`,
          `Time: ${shift.startTimeLabel} - ${shift.endTimeLabel}`,
          facilityAddress ? `Location: ${facilityAddress}` : '',
          shift.specialInstructions ? `Special Instructions: ${shift.specialInstructions}` : '',
          'Please contact Wezen Staffing if you need assistance.',
        ]
          .filter(Boolean)
          .join('\n'),
      });
    }
  } catch (error) {
    console.error('sendWorkersShiftCancelledEmail error:', error);
  }
}

async function sendFacilityShiftCancellationRequestEmail(requestId: string) {
  try {
    const request = await prisma.shiftRequest.findUnique({
      where: { id: requestId },
      include: {
        shift: {
          include: {
            facility: true,
          },
        },
        professional: {
          include: {
            user: true,
          },
        },
      },
    });

    if (!request) {
      console.warn('sendFacilityShiftCancellationRequestEmail: request not found', requestId);
      return;
    }

    const recipients = await getFacilityNotificationRecipients(request.shift.facilityId);

    if (!recipients.length) {
      console.warn(
        'sendFacilityShiftCancellationRequestEmail: no facility recipients found',
        request.shift.facilityId
      );
      return;
    }

    const workerName =
      `${request.professional.user.firstName || ''} ${request.professional.user.lastName || ''}`.trim() ||
      request.professional.user.email ||
      'Unknown Worker';

    const dateLabel = new Date(request.shift.date).toLocaleDateString();

    await sendEmail({
      to: recipients.join(','),
      subject: `Cancellation request: ${workerName} for ${request.shift.facility.name}`,
      html: `
        <h2>Worker requested cancellation</h2>
        <p><strong>Worker:</strong> ${workerName}</p>
        <p><strong>Email:</strong> ${request.professional.user.email || 'Not available'}</p>
        <p><strong>Facility:</strong> ${request.shift.facility.name}</p>
        <p><strong>Role:</strong> ${request.shift.role}</p>
        <p><strong>Shift Type:</strong> ${request.shift.shiftType}</p>
        <p><strong>Date:</strong> ${dateLabel}</p>
        <p><strong>Time:</strong> ${request.shift.startTimeLabel} - ${request.shift.endTimeLabel}</p>
        <p>The worker has requested cancellation of this approved shift.</p>
      `,
      text: [
        'Worker requested cancellation',
        `Worker: ${workerName}`,
        `Email: ${request.professional.user.email || 'Not available'}`,
        `Facility: ${request.shift.facility.name}`,
        `Role: ${request.shift.role}`,
        `Shift Type: ${request.shift.shiftType}`,
        `Date: ${dateLabel}`,
        `Time: ${request.shift.startTimeLabel} - ${request.shift.endTimeLabel}`,
        'The worker has requested cancellation of this approved shift.',
      ].join('\n'),
    });
  } catch (error) {
    console.error('sendFacilityShiftCancellationRequestEmail error:', error);
  }
}

async function getWorkerEligibility(professionalId: string) {
  const profile = await prisma.professionalProfile.findUnique({
    where: { id: professionalId },
    include: {
      documents: true,
      agreements: true,
    },
  });

  if (!profile) {
    return {
      eligible: false,
      reasons: ['Professional profile not found'],
    };
  }

  const reasons: string[] = [];

  if (!profile.approvedByWezen) {
    reasons.push('Worker has not been approved by Wezen yet');
  }

  const ica = profile.agreements.find((agreement) => agreement.agreementType === 'ICA');
  if (!ica || ica.status !== 'SIGNED') {
    reasons.push('Independent Contractor Agreement must be signed before requesting shifts');
  }

  const documentsByCategory = new Map<string, (typeof profile.documents)[number]>(profile.documents.map((doc) => [String(doc.category), doc]));

  const requiredDocumentGroups = [
    { label: 'LICENSE', categories: ['LICENSE'] },
    { label: 'CPR', categories: ['CPR'] },
    { label: 'PHYSICAL', categories: ['PHYSICAL'] },
    { label: 'TB_REPORT', categories: ['TB_REPORT'] },
    { label: 'ID', categories: ['ID', 'STATE_ID'] },
  ];

  for (const group of requiredDocumentGroups) {
    const doc = group.categories
      .map((category) => documentsByCategory.get(category))
      .find(Boolean);

    if (!doc) {
      reasons.push(`Missing required document: ${group.label}`);
      continue;
    }

    if (doc.status === 'REJECTED') {
      reasons.push(`Rejected required document: ${group.label}`);
      continue;
    }

    if (doc.status === 'EXPIRED' || (doc.expiresAt && doc.expiresAt < new Date())) {
      reasons.push(`Expired required document: ${group.label}`);
      continue;
    }

    if (doc.status !== 'APPROVED') {
      reasons.push(`Required document pending approval: ${group.label}`);
    }
  }

  return {
    eligible: reasons.length === 0,
    reasons,
  };
}

function calculateDistanceMiles(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
) {
  const toRad = (v: number) => (v * Math.PI) / 180;

  const R = 3958.8; // miles
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);

  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.sin(dLon / 2) ** 2;

  return R * (2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}



function isDocumentExpired(doc: { expiresAt?: Date | string | null }) {
  if (!doc.expiresAt) return false;
  return new Date(doc.expiresAt).getTime() < Date.now();
}

function getCurrentDocumentsByCategory<T extends {
  category: unknown;
  name?: string | null;
  status: string;
  expiresAt?: Date | string | null;
  createdAt: Date | string;
}>(documents: T[]) {
  const activeDocuments = documents.filter(
    (doc) => doc.status !== 'EXPIRED' && !(doc.name || '').includes('-old')
  );

  const score = (doc: T) => {
    const expired = isDocumentExpired(doc);
    if (doc.status === 'APPROVED' && !expired) return 500;
    if (doc.status === 'PENDING') return 400;
    if (doc.status === 'REJECTED') return 300;
    if (doc.status === 'APPROVED' && expired) return 200;
    return 0;
  };

  const sorted = [...activeDocuments].sort((a, b) => {
    const scoreDiff = score(b) - score(a);
    if (scoreDiff !== 0) return scoreDiff;

    return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
  });

  const byCategory = new Map<string, T>();

  for (const doc of sorted) {
    const category = String(doc.category);
    if (!byCategory.has(category)) {
      byCategory.set(category, doc);
    }
  }

  return Array.from(byCategory.values());
}

function isSensitiveIdentityDocument(document: { category: unknown; name?: string | null }) {
  const category = String(document.category || '').toUpperCase();
  const name = String(document.name || '');
  return category === 'SSN' || /(^|[^a-z])ssn([^a-z]|$)|social\s*security/i.test(name);
}

function getAdminVisibleDocuments<T extends {
  name?: string | null;
  status: string;
  expiresAt?: Date | string | null;
  createdAt: Date | string;
}>(documents: T[]) {
  // Internal admins need the complete upload history so that a file which is
  // still present in OneDrive never appears to have vanished from the portal.
  return [...documents].sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  );
}

const acceptedDocumentCategories = new Set([
  'ACH', 'LICENSE', 'CPR', 'PHYSICAL', 'TB_TEST', 'TB_REPORT', 'SSN', 'ID',
  'VACCINATION', 'BACKGROUND_CHECK', 'OTHER',
]);

function normalizeDocumentCategory(value: unknown) {
  const category = String(value || '').trim().toUpperCase();
  return category === 'STATE_ID' ? 'ID' : category;
}

function getFacilityShareableDocuments<T extends {
  category: unknown;
  name?: string | null;
  status: string;
  expiresAt?: Date | string | null;
  createdAt: Date | string;
}>(documents: T[]) {
  return documents
    .filter((document) => String(document.category || '').toUpperCase() !== 'ACH')
    .filter((document) => !isSensitiveIdentityDocument(document))
    .filter((document) => document.status !== 'EXPIRED' && !isDocumentExpired(document) && !(document.name || '').includes('-old'))
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}


async function isDefaultInternalAdmin(userId?: string | null) {
  if (!userId) return false;

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { email: true, role: true, isActive: true },
  });

  return Boolean(
    user &&
      user.isActive &&
      user.role === UserRole.INTERNAL_ADMIN &&
      user.email.toLowerCase() === 'admin@wezenstaffing.com'
  );
}

async function requireDefaultInternalAdmin(req: AuthedRequest, res: any) {
  const allowed = await isDefaultInternalAdmin(req.authUser?.userId);

  if (!allowed) {
    res.status(403).json({
      error: 'Only the default admin can perform delete/disable actions.',
    });
    return false;
  }

  return true;
}

async function sendPushToUser(userId: string, title: string, body: string, data?: Record<string, string>) {
  try {
    const tokens = await prisma.userDeviceToken.findMany({
      where: {
        userId,
        isActive: true,
      },
      select: {
        id: true,
        token: true,
        platform: true,
      },
    });

    const userPrefs = await prisma.user.findUnique({
      where: { id: userId },
      select: { appNotificationsEnabled: true, isActive: true },
    });

    if (!userPrefs?.isActive || userPrefs.appNotificationsEnabled === false) return;

    const iosTokens = tokens.filter((item) => item.platform === 'ios' || item.platform === 'iphone' || !item.platform);

    if (iosTokens.length === 0) return;

    const keyId = process.env.APNS_KEY_ID;
    const teamId = process.env.APNS_TEAM_ID;
    const bundleId = process.env.APNS_BUNDLE_ID;
    const privateKeyValue = process.env.APNS_PRIVATE_KEY;
    const keyPath = process.env.APNS_KEY_PATH;

    if (!keyId || !teamId || !bundleId || (!privateKeyValue && !keyPath)) {
      console.warn('APNs is not configured. Push notification skipped.', {
        userId,
        title,
      });
      return;
    }

    const privateKeyPem = privateKeyValue
      ? privateKeyValue.replace(/\\n/g, '\n')
      : fs.readFileSync(keyPath!, 'utf8');

    const privateKey = await importPKCS8(privateKeyPem, 'ES256');

    const jwt = await new SignJWT({})
      .setProtectedHeader({
        alg: 'ES256',
        kid: keyId,
      })
      .setIssuer(teamId)
      .setIssuedAt()
      .sign(privateKey);

    await Promise.all(
      iosTokens.map(async ({ id, token }) => {
        const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
          const apnsHost =
            process.env.APNS_ENV === 'production'
              ? 'https://api.push.apple.com'
              : 'https://api.sandbox.push.apple.com';

          const client = http2.connect(apnsHost);

          client.on('error', reject);

          const req = client.request({
            ':method': 'POST',
            ':path': `/3/device/${token}`,
            authorization: `bearer ${jwt}`,
            'apns-topic': bundleId,
            'apns-push-type': 'alert',
            'apns-priority': '10',
            'content-type': 'application/json',
          });

          let responseBody = '';
          let status = 0;

          req.on('response', (headers) => {
            status = Number(headers[':status'] || 0);
          });

          req.setEncoding('utf8');
          req.on('data', (chunk) => {
            responseBody += chunk;
          });

          req.on('end', () => {
            client.close();
            resolve({ status, body: responseBody });
          });

          req.on('error', (error) => {
            client.close();
            reject(error);
          });

          req.end(JSON.stringify({
            aps: {
              alert: {
                title,
                body,
              },
              sound: 'default',
            },
            ...(data || {}),
            data: data || {},
          }));
        });

        if (result.status < 200 || result.status >= 300) {
          console.error('APNs send failed', {
            userId,
            tokenId: id,
            status: result.status,
            responseText: result.body,
          });

          if (result.status === 400 || result.status === 410) {
            await prisma.userDeviceToken.update({
              where: { id },
              data: { isActive: false },
            });
          }
        } else {
          console.log('APNs send succeeded', {
            userId,
            tokenId: id,
            status: result.status,
          });
        }
      })
    );
  } catch (error) {
    console.error('sendPushToUser error:', error);
  }
}

async function sendPushToFacilityAdmins(facilityId: string, title: string, body: string, data?: Record<string, string>) {
  const [admins, staff] = await Promise.all([
    prisma.facilityAdmin.findMany({
      where: { facilityId },
      select: { userId: true },
    }),
    prisma.facilityStaff.findMany({
      where: { facilityId },
      select: { userId: true },
    }),
  ]);

  const userIds = [...new Set([...admins, ...staff].map((item) => item.userId))];

  await Promise.all(
    userIds.map((userId) => sendPushToUser(userId, title, body, data))
  );
}

async function createWorkerNotification(params: {
  professionalId: string;
  type: NotificationType;
  title: string;
  message: string;
}) {
  await prisma.workerNotification.create({
    data: {
      professionalId: params.professionalId,
      type: params.type,
      title: params.title,
      message: params.message,
    },
  });

  const professional = await prisma.professionalProfile.findUnique({
    where: { id: params.professionalId },
    select: { userId: true },
  });

  if (professional?.userId) {
    await sendPushToUser(professional.userId, params.title, params.message);
  }
}

async function createFacilityNotification(params: {
  facilityId: string;
  type: NotificationType;
  title: string;
  message: string;
  pushData?: Record<string, string>;
}) {
  await prisma.facilityNotification.create({
    data: {
      facilityId: params.facilityId,
      type: params.type,
      title: params.title,
      message: params.message,
    },
  });

  await sendPushToFacilityAdmins(params.facilityId, params.title, params.message, params.pushData);
}


async function createAdminAuditLog(params: {
  actorUserId?: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  summary: string;
  detailsJson?: unknown;
}) {
  try {
    let actorEmail: string | null = null;

    if (params.actorUserId) {
      const actor = await prisma.user.findUnique({
        where: { id: params.actorUserId },
        select: { email: true },
      });
      actorEmail = actor?.email || null;
    }

    await prisma.adminAuditLog.create({
      data: {
        actorUserId: params.actorUserId || null,
        actorEmail,
        action: params.action,
        entityType: params.entityType,
        entityId: params.entityId || null,
        summary: params.summary,
        detailsJson: params.detailsJson as any,
      },
    });
  } catch (error) {
    console.error('createAdminAuditLog error:', error);
  }
}

async function createAchAuditEvent(params: {
  enrollmentId: string;
  actorUserId?: string | null;
  action: string;
  metadataJson?: Record<string, unknown>;
  req?: Request;
}) {
  await prisma.achAuditEvent.create({
    data: {
      enrollmentId: params.enrollmentId,
      actorUserId: params.actorUserId || null,
      action: params.action,
      metadataJson: params.metadataJson as any,
      ipAddress: params.req?.ip || null,
      userAgent: String(params.req?.headers['user-agent'] || '').slice(0, 500) || null,
    },
  });
}

async function requireAchPayrollAdmin(req: AuthedRequest, res: Response) {
  if (req.authUser?.role !== 'INTERNAL_ADMIN') {
    res.status(403).json({ error: 'Payroll administrator access is required.' });
    return false;
  }

  const configured = String(process.env.ACH_PAYROLL_ADMIN_EMAILS || 'valleyk@wezenstaffing.com')
    .split(/[;,]/)
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);

  if (!configured.length) {
    res.status(503).json({ error: 'ACH payroll administrator allowlist is not configured.' });
    return false;
  }

  const user = await prisma.user.findUnique({
    where: { id: req.authUser.userId },
    select: { email: true, isActive: true },
  });

  if (!user?.isActive || !configured.includes(user.email.toLowerCase())) {
    res.status(403).json({ error: 'You are not authorized to access ACH enrollment records.' });
    return false;
  }

  return true;
}

async function createAdminNotification(params: {
  userId: string;
  type: NotificationType;
  title: string;
  message: string;
}) {
  await prisma.adminNotification.create({
    data: {
      userId: params.userId,
      type: params.type,
      title: params.title,
      message: params.message,
    },
  });

  await sendPushToUser(params.userId, params.title, params.message);
}

async function getWorkerDashboardData(userId: string) {
  const professional = await prisma.professionalProfile.findUnique({
    where: { userId },
    include: {
      user: true,
      documents: true,
      agreements: true,
      requests: {
        include: {
          shift: {
            include: {
              facility: true,
            },
          },
        },
        orderBy: [{ requestedAt: 'desc' }],
      },
    },
  });

  if (!professional) {
    return null;
  }

  const currentDocuments = getCurrentDocumentsByCategory(professional.documents);
  const approvedDocs = currentDocuments.filter((doc) => doc.status === 'APPROVED' && !isDocumentExpired(doc)).length;
  const pendingDocs = currentDocuments.filter((doc) => doc.status === 'PENDING').length;
  const rejectedDocs = currentDocuments.filter((doc) => doc.status === 'REJECTED').length;
  const expiredDocs = currentDocuments.filter((doc) => doc.status === 'EXPIRED' || isDocumentExpired(doc)).length;

  const ica = professional.agreements.find((agreement) => agreement.agreementType === 'ICA');
  const eligibility = await getWorkerEligibility(professional.id);

  const requestedCount = professional.requests.length;
  const approvedRequestCount = professional.requests.filter(
    (request) => request.status === 'APPROVED'
  ).length;
  const pendingRequestCount = professional.requests.filter(
    (request) => request.status === 'REQUESTED' || request.status === 'UNDER_REVIEW'
  ).length;
  const rejectedRequestCount = professional.requests.filter(
    (request) => request.status === 'REJECTED'
  ).length;

  const upcomingShifts = professional.requests
  .filter((request) => request.status === 'APPROVED')
  .filter((request) => new Date(request.shift.date) >= new Date(new Date().toDateString()))
  .sort((a, b) => +new Date(a.shift.date) - +new Date(b.shift.date))
  .slice(0, 5)
  .map((request) => ({
    id: request.shift.id,
    facilityName: request.shift.facility.name,
    role: request.shift.role,
    shiftType: request.shift.shiftType,
    date: request.shift.date,
    time: `${request.shift.startTimeLabel} - ${request.shift.endTimeLabel}`,
    startTimeLabel: request.shift.startTimeLabel,
    endTimeLabel: request.shift.endTimeLabel,
    city: request.shift.facility.city,
    state: request.shift.facility.state,
    address: [
      request.shift.facility.city,
      request.shift.facility.state,
      request.shift.facility.zipCode,
    ]
      .filter(Boolean)
      .join(', '),
    specialInstructions: request.shift.specialInstructions ?? null,
    status: request.status,
  }));

  return {
    profile: {
      professionalId: professional.id,
      firstName: professional.user.firstName,
      lastName: professional.user.lastName,
      email: professional.user.email,
      role: professional.role,
      onboardingStatus: professional.onboardingStatus,
      approvedByWezen: professional.approvedByWezen,
    },
    stats: {
      profileStatus: professional.approvedByWezen ? 'APPROVED' : 'UNDER_REVIEW',
      documents: {
        approved: approvedDocs,
        pending: pendingDocs,
        rejected: rejectedDocs,
        expired: expiredDocs,
        total: currentDocuments.length,
      },
      agreementStatus: ica?.status ?? 'NOT_STARTED',
      requests: {
        total: requestedCount,
        approved: approvedRequestCount,
        pending: pendingRequestCount,
        rejected: rejectedRequestCount,
      },
      upcomingShiftCount: upcomingShifts.length,
      eligibleForShifts: eligibility.eligible,
      eligibilityReasons: eligibility.reasons,
    },
    upcomingShifts,
  };
}

async function getProfessionalProfileIdForUser(userId: string) {
  const profile = await prisma.professionalProfile.findUnique({
    where: { userId },
    select: { id: true },
  });

  return profile?.id ?? null;
}

async function getFacilityIdForUser(userId: string) {
  const facilityAdmin = await prisma.facilityAdmin.findUnique({
    where: { userId },
    select: { facilityId: true },
  });

  if (facilityAdmin?.facilityId) return facilityAdmin.facilityId;

  const facilityStaff = await prisma.facilityStaff.findUnique({
    where: { userId },
    select: { facilityId: true },
  });

  return facilityStaff?.facilityId ?? null;
}

function generateInviteCode(length = 10) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let result = '';
  for (let i = 0; i < length; i += 1) {
    result += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return result;
}

async function ensureFacilityIsActive(facilityId: string) {
  const facility = await prisma.facility.findUnique({
    where: { id: facilityId },
    select: { id: true, isActive: true, name: true },
  });

  if (!facility) {
    return { ok: false as const, error: 'Facility not found' };
  }

  if (!facility.isActive) {
    return {
      ok: false as const,
      error: 'Facility access has been deactivated. Please contact Wezen Staffing support.',
    };
  }

  return { ok: true as const, facility };
}

function getUploadsFilePathFromUrl(fileUrl: string) {
  try {
    if (fileUrl.startsWith('http://') || fileUrl.startsWith('https://')) {
      const url = new URL(fileUrl);
      const pathname = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
      return path.join(process.cwd(), pathname);
    }

    const cleaned = decodeURIComponent(fileUrl.replace(/^\/+/, ''));
    return path.join(process.cwd(), cleaned);
  } catch {
    const cleaned = decodeURIComponent(fileUrl.replace(/^\/+/, ''));
    return path.join(process.cwd(), cleaned);
  }
}

function getExtensionFromMimeType(mimeType?: string | null) {
  if (!mimeType) return '';

  if (mimeType === 'application/pdf') return '.pdf';
  if (mimeType === 'image/jpeg') return '.jpg';
  if (mimeType === 'image/png') return '.png';
  if (mimeType === 'image/gif') return '.gif';
  if (mimeType === 'image/webp') return '.webp';
  if (mimeType === 'application/msword') return '.doc';
  if (
    mimeType ===
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  ) return '.docx';
  return '';
}

function safeDownloadName(doc: {
  category: string;
  id: string;
  name: string;
  mimeType?: string | null;
}) {
  const cleaned = doc.name.replace(/[\/\\:*?"<>|]/g, '_').trim();

  const hasExtension = /\.[A-Za-z0-9]+$/.test(cleaned);
  const extension = hasExtension ? '' : getExtensionFromMimeType(doc.mimeType);

  return `${doc.category}-${doc.id}-${cleaned}${extension}`;
}

async function canUserAccessDocument(userId: string, role: string, documentId: string) {
  const document = await prisma.professionalDocument.findUnique({
    where: { id: documentId },
    include: {
      professional: {
        include: {
          requests: {
            include: {
              shift: {
                select: {
                  facilityId: true,
                },
              },
            },
          },
        },
      },
    },
  });

  if (!document) {
    return { ok: false as const, error: 'Document not found', document: null };
  }

  if (role === 'INTERNAL_ADMIN') {
    return { ok: true as const, document };
  }

  if (role === 'FACILITY_ADMIN') {
    if (String(document.category).toUpperCase() === 'ACH') {
      return { ok: false as const, error: 'ACH payroll documents are not available to facilities', document: null };
    }
    if (isSensitiveIdentityDocument(document)) {
      return { ok: false as const, error: 'Sensitive identity documents are not available to facilities', document: null };
    }
    const facilityId = await getFacilityIdForUser(userId);

    if (!facilityId) {
      return { ok: false as const, error: 'Facility admin not found', document: null };
    }

    const belongsToFacility = document.professional.requests.some(
      (request) => request.shift.facilityId === facilityId
    );

    if (!belongsToFacility) {
      return { ok: false as const, error: 'Forbidden', document: null };
    }

    return { ok: true as const, document };
  }

  if (role === 'PROFESSIONAL' && document.professional.userId === userId) {
    return { ok: true as const, document };
  }

  return { ok: false as const, error: 'Forbidden', document: null };
}

function getTimeZoneOffsetMs(timeZone: string, date: Date): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    timeZoneName: 'shortOffset',
    hour: '2-digit',
  }).formatToParts(date);

  const value = parts.find((part) => part.type === 'timeZoneName')?.value || 'GMT';
  const match = value.match(/^GMT([+-])(\d{1,2})(?::(\d{2}))?$/);

  if (!match) return 0;

  const sign = match[1] === '-' ? -1 : 1;
  const hours = Number(match[2] || 0);
  const minutes = Number(match[3] || 0);

  return sign * ((hours * 60 + minutes) * 60 * 1000);
}

function buildShiftStartDate(shiftDate: Date, startTimeLabel: string): Date {
  const timeZone = process.env.SHIFT_TIMEZONE || 'America/Los_Angeles';
  const base = new Date(shiftDate);

  const dateParts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(base);

  const year = Number(dateParts.find((part) => part.type === 'year')?.value);
  const month = Number(dateParts.find((part) => part.type === 'month')?.value);
  const day = Number(dateParts.find((part) => part.type === 'day')?.value);

  const match = startTimeLabel.trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);

  if (!match || !year || !month || !day) {
    return base;
  }

  let hours = Number(match[1]);
  const minutes = Number(match[2]);
  const meridiem = match[3].toUpperCase();

  if (meridiem === 'AM' && hours === 12) {
    hours = 0;
  } else if (meridiem === 'PM' && hours !== 12) {
    hours += 12;
  }

  const wallClockAsUtc = new Date(Date.UTC(year, month - 1, day, hours, minutes, 0, 0));
  const offsetMs = getTimeZoneOffsetMs(timeZone, wallClockAsUtc);

  return new Date(wallClockAsUtc.getTime() - offsetMs);
}

const allowedOrigins = [
  process.env.FRONTEND_URL || 'http://localhost:3001',
  process.env.FRONTEND_URL_WWW || '',
  process.env.FRONTEND_URL_APP || '',
  'http://localhost:3005',
  'http://localhost:3010',
  'capacitor://localhost',
  'ionic://localhost',
  'https://wezenstaffing.com',
  'https://www.wezenstaffing.com',
].filter(Boolean);

app.use(
  cors({
    origin(origin, callback) {
      if (!origin) {
        return callback(null, true);
      }

      if (allowedOrigins.includes(origin)) {
        return callback(null, true);
      }

      console.warn(`CORS blocked for origin: ${origin}`);
      return callback(null, false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    optionsSuccessStatus: 204,
  })
);

app.set('trust proxy', 1);

app.use(express.json({ limit: '2mb' }));
app.use(cookieParser());
app.use('/api/auth/microsoft',siteMicrosoftRouter(prisma,'staffing',requireRole('INTERNAL_ADMIN'),req=>String((req as AuthedRequest).authUser!.userId)));
app.use('/uploads', express.static(uploadsDir));
app.use(cookieParser());

app.get('/health', async (_req, res) => {
  res.json({ status: 'ok', service: 'staffing-api' });
});

const contactMessageSchema = z.object({
  name: z.string().trim().min(2).max(100),
  email: z.string().trim().email().max(254),
  role: z.enum(['Professional', 'Facility', 'General']).optional().or(z.literal('')),
  message: z.string().trim().min(10).max(5000),

  // Anti-bot fields.
  website: z.string().max(0).optional().default(''),
  formStartedAt: z.number().int().positive(),
  turnstileToken: z.string().trim().min(1).max(4096),
});

const contactRateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: 'Too many contact requests. Please try again later.',
  },
});

type TurnstileVerificationResponse = {
  success: boolean;
  hostname?: string;
  action?: string;
  challenge_ts?: string;
  'error-codes'?: string[];
};

async function verifyTurnstile(
  token: string,
  remoteIp: string | undefined,
  expectedAction: string
) {
  const secret = process.env.TURNSTILE_SECRET_KEY;

  if (!secret) {
    throw new Error('TURNSTILE_SECRET_KEY is not configured');
  }

  const body = new URLSearchParams();
  body.set('secret', secret);
  body.set('response', token);

  if (remoteIp) {
    body.set('remoteip', remoteIp);
  }

  const response = await fetch(
    'https://challenges.cloudflare.com/turnstile/v0/siteverify',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
    }
  );

  if (!response.ok) {
    throw new Error(
      `Turnstile Siteverify returned HTTP ${response.status}`
    );
  }

  const result =
    (await response.json()) as TurnstileVerificationResponse;

  if (!result.success) {
    return result;
  }

  if (result.action !== expectedAction) {
    console.warn('TURNSTILE BLOCKED action mismatch', {
      expectedAction,
      receivedAction: result.action,
      hostname: result.hostname,
    });

    return {
      ...result,
      success: false,
    };
  }

  const allowedHostnames =
    process.env.NODE_ENV === 'production'
      ? new Set(['wezenstaffing.com', 'www.wezenstaffing.com'])
      : new Set(['wezenstaffing.com', 'www.wezenstaffing.com', 'localhost']);

  if (!result.hostname || !allowedHostnames.has(result.hostname.toLowerCase())) {
    console.warn('TURNSTILE BLOCKED hostname mismatch', {
      expectedHostnames: [...allowedHostnames],
      receivedHostname: result.hostname,
      action: result.action,
    });

    return {
      ...result,
      success: false,
    };
  }

  return result;
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

app.post('/api/contact', contactRateLimiter, async (req, res) => {
  const parsed = contactMessageSchema.safeParse(req.body);

  if (!parsed.success) {
    console.warn('CONTACT BLOCKED invalid payload', {
      ip: req.ip,
    });
    return res.status(400).json({ error: 'Invalid contact form submission.' });
  }

  // Honeypot. Humans never fill this field.
  if (parsed.data.website) {
    console.warn('CONTACT BLOCKED honeypot', {
      ip: req.ip,
    });

    // Return success so bots do not learn why they were blocked.
    return res.json({ ok: true });
  }

  // Humans should not realistically complete the form in under 3 seconds.
  const elapsedMs = Date.now() - parsed.data.formStartedAt;

  if (elapsedMs < 3000 || elapsedMs > 24 * 60 * 60 * 1000) {
    console.warn('CONTACT BLOCKED timing', {
      ip: req.ip,
      elapsedMs,
    });

    return res.json({ ok: true });
  }

  try {
    const turnstileResult = await verifyTurnstile(
      parsed.data.turnstileToken,
      req.ip,
      'contact'
    );

    if (!turnstileResult.success) {
      console.warn('CONTACT BLOCKED turnstile', {
        ip: req.ip,
        hostname: turnstileResult.hostname,
        errors: turnstileResult['error-codes'],
      });

      return res.status(403).json({
        error: 'Verification failed. Please try again.',
      });
    }

    const supportEmail =
      process.env.SUPPORT_EMAIL || 'support@wezenstaffing.com';

    const roleLabel = parsed.data.role || 'Not specified';

    const safeName = escapeHtml(parsed.data.name);
    const safeEmail = escapeHtml(parsed.data.email);
    const safeRole = escapeHtml(roleLabel);
    const safeMessage = escapeHtml(parsed.data.message)
      .replace(/\n/g, '<br />');

    await sendEmail({
      to: supportEmail,
      subject: `Website contact message from ${parsed.data.name}`,
      html: `
        <h2>New Wezen Staffing contact message</h2>
        <p><strong>Name:</strong> ${safeName}</p>
        <p><strong>Email:</strong> ${safeEmail}</p>
        <p><strong>Role:</strong> ${safeRole}</p>
        <p><strong>Message:</strong></p>
        <p>${safeMessage}</p>
      `,
      text: [
        'New Wezen Staffing contact message',
        `Name: ${parsed.data.name}`,
        `Email: ${parsed.data.email}`,
        `Role: ${roleLabel}`,
        '',
        parsed.data.message,
      ].join('\n'),
    });

    console.log('CONTACT SENT', {
      ip: req.ip,
      email: parsed.data.email,
    });

    return res.json({ ok: true });
  } catch (error) {
    console.error('POST /api/contact error:', error);
    return res.status(500).json({ error: 'Failed to send contact message' });
  }
});


const registerProfessionalSchema = z.object({
  email: z.email(),
  password: z.string().min(6),
  firstName: z.string().min(1),
  lastName: z.string().min(1),
  phone: z.string().trim().optional(),
  addressLine1: z.string().trim().optional(),
  addressLine2: z.string().trim().optional(),
  openShiftAlertsEnabled: z.boolean().optional(),
  openShiftAlertRadiusMiles: z.number().int().positive().optional(),
  role: z.nativeEnum(ClinicianRole),
  city: z.string().optional(),
  state: z.string().optional(),
  zipCode: z.string().optional(),
  turnstileToken: z.string().trim().min(1).max(4096),
  website: z.string().max(0).optional().default(''),
  formStartedAt: z.number().int().positive(),
});

const createFacilitySchema = z.object({
  name: z.string().min(1),
  facilityType: z.string().min(1),
  city: z.string().min(1),
  state: z.string().min(1),
  zipCode: z.string().min(1),
  defaultCnaRateCents: z.number().int().nonnegative().optional(),
  defaultLvnRateCents: z.number().int().nonnegative().optional(),
  defaultRnRateCents: z.number().int().nonnegative().optional(),
  allowRateOverride: z.boolean().optional(),
  defaultAmStartTimeLabel: z.string().trim().optional().nullable(),
  defaultAmEndTimeLabel: z.string().trim().optional().nullable(),
  defaultPmStartTimeLabel: z.string().trim().optional().nullable(),
  defaultPmEndTimeLabel: z.string().trim().optional().nullable(),
  defaultNocStartTimeLabel: z.string().trim().optional().nullable(),
  defaultNocEndTimeLabel: z.string().trim().optional().nullable(),
});

const updateFacilitySchema = z.object({
  name: z.string().min(1),
  facilityType: z.string().min(1),
  city: z.string().min(1),
  state: z.string().min(1),
  zipCode: z.string().min(1),
  defaultCnaRateCents: z.number().int().nonnegative().nullable().optional(),
  defaultLvnRateCents: z.number().int().nonnegative().nullable().optional(),
  defaultRnRateCents: z.number().int().nonnegative().nullable().optional(),
  allowRateOverride: z.boolean().optional(),
  defaultAmStartTimeLabel: z.string().trim().optional().nullable(),
  defaultAmEndTimeLabel: z.string().trim().optional().nullable(),
  defaultPmStartTimeLabel: z.string().trim().optional().nullable(),
  defaultPmEndTimeLabel: z.string().trim().optional().nullable(),
  defaultNocStartTimeLabel: z.string().trim().optional().nullable(),
  defaultNocEndTimeLabel: z.string().trim().optional().nullable(),
});

const updateFacilitySettingsSchema = z.object({
  name: z.string().min(1),
  facilityType: z.string().optional(),
  addressLine1: z.string().trim().optional().nullable(),
  addressLine2: z.string().trim().optional().nullable(),
  city: z.string().optional(),
  state: z.string().optional(),
  zipCode: z.string().optional(),

  firstName: z.string().trim().optional().nullable(),
  lastName: z.string().trim().optional().nullable(),
  phone: z.string().trim().optional().nullable(),
  notificationEmail: z.string().trim().email().optional().nullable(),

  contactEmail: z.string().trim().email().optional().nullable(),
  contactPhone: z.string().trim().optional().nullable(),

  defaultCnaRateCents: z.number().int().nonnegative().nullable().optional(),
  defaultLvnRateCents: z.number().int().nonnegative().nullable().optional(),
  defaultRnRateCents: z.number().int().nonnegative().nullable().optional(),
  allowRateOverride: z.boolean().optional(),

  defaultAmStartTimeLabel: z.string().trim().optional().nullable(),
  defaultAmEndTimeLabel: z.string().trim().optional().nullable(),
  defaultPmStartTimeLabel: z.string().trim().optional().nullable(),
  defaultPmEndTimeLabel: z.string().trim().optional().nullable(),
  defaultNocStartTimeLabel: z.string().trim().optional().nullable(),
  defaultNocEndTimeLabel: z.string().trim().optional().nullable(),
});

const adminShiftOverrideSchema = z.object({
  reason: z.string().min(3),
});

const adminSettingsSchema = z.object({
  firstName: z.string().optional(),
  lastName: z.string().optional(),
  notificationEmail: z.string().email().optional().or(z.literal('')),
  notifyNewWorkerSignup: z.boolean(),
  notifyDocumentUploads: z.boolean(),
  notifyAgreementSigned: z.boolean(),
  notifyWorkerReadyForReview: z.boolean(),
});

const adminChangePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(8),
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(8),
});

const updateWorkerPayRatesSchema = z.object({
  regularPayRateCents: z.number().int().nonnegative().nullable().optional(),
  overtimePayRateCents: z.number().int().nonnegative().nullable().optional(),
  doublePayRateCents: z.number().int().nonnegative().nullable().optional(),
});

const professionalRegistrationRateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: 'Too many registration attempts. Please try again later.',
  },
});

app.post(
  '/api/auth/register-professional',
  professionalRegistrationRateLimiter,
  async (req, res) => {
  const parsed = registerProfessionalSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  if (parsed.data.website) {
    console.warn('PROFESSIONAL SIGNUP BLOCKED honeypot', {
      ip: req.ip,
    });
    return res.status(201).json({ data: { ok: true } });
  }

  const signupElapsedMs = Date.now() - parsed.data.formStartedAt;
  if (
    signupElapsedMs < 5000 ||
    signupElapsedMs > 2 * 60 * 60 * 1000
  ) {
    console.warn('PROFESSIONAL SIGNUP BLOCKED timing', {
      ip: req.ip,
      elapsedMs: signupElapsedMs,
    });
    return res.status(400).json({
      error: 'Please reload the signup page and try again.',
    });
  }

  try {
    const turnstileResult = await verifyTurnstile(
      parsed.data.turnstileToken,
      req.ip,
      'register_professional'
    );

    if (!turnstileResult.success) {
      console.warn('PROFESSIONAL SIGNUP BLOCKED turnstile', {
        ip: req.ip,
        email: parsed.data.email,
        hostname: turnstileResult.hostname,
        errors: turnstileResult['error-codes'],
      });

      return res.status(403).json({
        error: 'Verification failed. Please try again.',
      });
    }

    const existing = await prisma.user.findUnique({
      where: { email: parsed.data.email },
    });

    if (existing) {
      return res.status(409).json({ error: 'Email already in use' });
    }

    const passwordHash = await hashPassword(parsed.data.password);

    const user = await prisma.user.create({
      data: {
        workerCode: null,
        email: parsed.data.email,
        passwordHash,
        role: UserRole.PROFESSIONAL,
        firstName: parsed.data.firstName,
        lastName: parsed.data.lastName,
        phone: parsed.data.phone || null,
        professional: {
          create: {
            role: parsed.data.role,
            addressLine1: parsed.data.addressLine1 || null,
            addressLine2: parsed.data.addressLine2 || null,
            city: parsed.data.city,
            state: parsed.data.state,
            zipCode: parsed.data.zipCode,
            onboardingStatus: 'PENDING',
            approvedByWezen: false,
            openShiftAlertsEnabled: parsed.data.openShiftAlertsEnabled ?? false,
            openShiftAlertRadiusMiles: parsed.data.openShiftAlertRadiusMiles ?? 50,
          },
        },
      },
    });

    const professional = await prisma.professionalProfile.findUnique({
      where: { userId: user.id },
      select: { id: true },
    });

    console.info('PROFESSIONAL SIGNUP CREATED', {
      userId: user.id,
      professionalId: professional?.id ?? null,
      ip: req.ip,
      turnstileHostname: turnstileResult.hostname,
      turnstileAction: turnstileResult.action,
    });

    const token = signAuthToken({
      userId: user.id,
      role: user.role,
    });

    setAuthCookie(res, token);

    try {
      const admins = await prisma.user.findMany({
        where: {
          role: 'INTERNAL_ADMIN',
          isActive: true,
          notifyNewWorkerSignup: true,
        },
        select: { id: true },
      });

      await Promise.all(
        admins.map((admin) =>
          createAdminNotification({
            userId: admin.id,
            type: 'GENERAL',
            title: 'New worker signup',
            message: `${parsed.data.firstName} ${parsed.data.lastName} created a professional profile and needs review.`,
          })
        )
      );
    } catch (notificationError) {
      console.error('New worker signup admin notification failed:', notificationError);
    }

    res.status(201).json({
      data: {
        userId: user.id,
        role: user.role,
        professionalId: professional?.id ?? null,
        token,
      },
    });
  } catch (error) {
    console.error('POST /api/auth/register-professional error:', error);
    res.status(500).json({ error: 'Failed to register professional' });
  }
  }
);

const registerFacilitySchema = z.object({
  email: z.email(),
  password: z.string().min(8),
  firstName: z.string().min(1),
  lastName: z.string().min(1),
  inviteCode: z.string().min(1),
  turnstileToken: z.string().trim().min(1).max(4096),
});


const facilityRegistrationRateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: 'Too many facility registration attempts. Please try again later.',
  },
});

app.post(
  '/api/auth/register-facility',
  facilityRegistrationRateLimiter,
  async (req, res) => {
  const parsed = registerFacilitySchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  try {
    const turnstileResult = await verifyTurnstile(
      parsed.data.turnstileToken,
      req.ip,
      'register_facility'
    );

    if (!turnstileResult.success) {
      console.warn('FACILITY SIGNUP BLOCKED turnstile', {
        ip: req.ip,
        email: parsed.data.email,
        hostname: turnstileResult.hostname,
        errors: turnstileResult['error-codes'],
      });

      return res.status(403).json({
        error: 'Verification failed. Please try again.',
      });
    }

    const invite = await prisma.facilityInvite.findUnique({
      where: {
        inviteCode: parsed.data.inviteCode,
      },
      include: {
        facility: true,
      },
    });

    if (!invite) {
      return res.status(400).json({ error: 'Invalid facility invite code' });
    }

    if (invite.isUsed) {
      return res.status(400).json({ error: 'This facility invite code has already been used' });
    }

    if (invite.expiresAt && invite.expiresAt < new Date()) {
      return res.status(400).json({ error: 'This facility invite code has expired' });
    }

    if (
      invite.email &&
      invite.email.toLowerCase() !== parsed.data.email.toLowerCase()
    ) {
      return res.status(400).json({
        error: 'This invite code is not valid for the provided email address',
      });
    }

    const existing = await prisma.user.findUnique({
      where: { email: parsed.data.email.toLowerCase() },
    });

    if (existing) {
      return res.status(409).json({ error: 'Email already in use' });
    }

    const passwordHash = await hashPassword(parsed.data.password);

    const user = await prisma.user.create({
      data: {
        email: parsed.data.email.toLowerCase(),
        passwordHash,
        role: UserRole.FACILITY_ADMIN,
        firstName: parsed.data.firstName,
        lastName: parsed.data.lastName,
      },
    });

    const facilityAdmin = await prisma.facilityAdmin.create({
      data: {
        userId: user.id,
        facilityId: invite.facilityId,
      },
      include: {
        facility: true,
      },
    });

    await prisma.facilityInvite.update({
      where: { id: invite.id },
      data: {
        isUsed: true,
        usedAt: new Date(),
      },
    });

    const token = signAuthToken({
      userId: user.id,
      role: UserRole.FACILITY_ADMIN,
    });

    setAuthCookie(res, token);

    try {
      const admins = await prisma.user.findMany({
        where: {
          role: 'INTERNAL_ADMIN',
          isActive: true,
          notifyNewWorkerSignup: true,
        },
        select: { id: true },
      });

      await Promise.all(
        admins.map((admin) =>
          createAdminNotification({
            userId: admin.id,
            type: 'GENERAL',
            title: 'New worker signup',
            message: `${parsed.data.firstName} ${parsed.data.lastName} created a professional profile and needs review.`,
          })
        )
      );
    } catch (notificationError) {
      console.error('New worker signup admin notification failed:', notificationError);
    }

    res.status(201).json({
      data: {
        userId: user.id,
        role: user.role,
        facilityId: facilityAdmin.facilityId,
        token,
      },
    });
  } catch (error) {
    console.error('POST /api/auth/register-facility error:', error);
    res.status(500).json({ error: 'Failed to register facility' });
  }
  }
);

const loginRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  message: {
    error: 'Too many login attempts. Please wait and try again.',
  },
});

const forgotPasswordRateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: 'Too many password reset requests. Please try again later.',
  },
});

const resetPasswordRateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: 'Too many password reset attempts. Please try again later.',
  },
});

const loginSchema = z.object({
  portal: z.enum(['admin', 'professional', 'facility']).optional(),
  email: z.email(),
  password: z.string().min(6),
});

const webLoginSchema = loginSchema.extend({
  turnstileToken: z.string().trim().min(1).max(4096),
});

const mfaVerifySchema = z.object({
  challengeToken: z.string().min(20),
  code: z.string().trim().min(6).max(20),
});

const passwordResetRequestSchema = z.object({
  email: z.email(),
});

const passwordResetConfirmSchema = z.object({
  token: z.string().min(20),
  newPassword: z.string().min(8),
});

function hashResetToken(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

function getPasswordResetBaseUrl() {
  return (
    process.env.STAFFING_WEB_BASE_URL ||
    process.env.FRONTEND_BASE_URL ||
    'https://wezenstaffing.com'
  ).replace(/\/$/, '');
}

async function sendPasswordSetupEmail(params: {
  userId: string;
  email: string;
  firstName?: string | null;
  subject: string;
  intro: string;
}) {
  await prisma.passwordResetToken.updateMany({
    where: {
      userId: params.userId,
      usedAt: null,
      expiresAt: { gt: new Date() },
    },
    data: { usedAt: new Date() },
  });

  const token = randomBytes(32).toString('hex');
  const tokenHash = hashResetToken(token);
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

  await prisma.passwordResetToken.create({
    data: {
      userId: params.userId,
      tokenHash,
      expiresAt,
    },
  });

  const resetUrl = `${getPasswordResetBaseUrl()}/reset-password?token=${encodeURIComponent(token)}`;
  const appResetUrl = `${getPasswordResetBaseUrl()}/app/reset-password/index.html?token=${encodeURIComponent(token)}`;

  await sendEmail({
    to: params.email,
    subject: params.subject,
    html: `
      <h2>Set up your Wezen Staffing password</h2>
      <p>Hello ${params.firstName || 'there'},</p>
      <p>${params.intro}</p>
      <p>Use the link below to create your password. This link expires in 24 hours.</p>
      <p><a href="${resetUrl}">Create Password</a></p>
      <p>If you are using the iPhone app, open this link from your phone: <a href="${appResetUrl}">Create Password in App</a></p>
    `,
    text: [
      'Set up your Wezen Staffing password',
      params.intro,
      `Create your password here. This link expires in 24 hours: ${resetUrl}`,
      `iPhone app link: ${appResetUrl}`,
    ].join('\n'),
  });
}

app.post(
  '/api/auth/forgot-password',
  forgotPasswordRateLimiter,
  async (req, res) => {
  const parsed = passwordResetRequestSchema.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  try {
    const email = parsed.data.email.toLowerCase().trim();

    const user = await prisma.user.findUnique({
      where: { email },
      select: {
        id: true,
        email: true,
        firstName: true,
        isActive: true,
        isSystemUser: true,
      },
    });

    if (!user || !user.isActive || user.isSystemUser) {
      return res.json({ ok: true });
    }

    await prisma.passwordResetToken.updateMany({
      where: {
        userId: user.id,
        usedAt: null,
        expiresAt: { gt: new Date() },
      },
      data: { usedAt: new Date() },
    });

    const token = randomBytes(32).toString('hex');
    const tokenHash = hashResetToken(token);
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000);

    await prisma.passwordResetToken.create({
      data: {
        userId: user.id,
        tokenHash,
        expiresAt,
      },
    });

    const resetUrl = `${getPasswordResetBaseUrl()}/reset-password?token=${encodeURIComponent(token)}`;
    const appResetUrl = `${getPasswordResetBaseUrl()}/app/reset-password/index.html?token=${encodeURIComponent(token)}`;

    await sendEmail({
      to: user.email,
      subject: 'Reset your Wezen Staffing password',
      html: `
        <h2>Reset your password</h2>
        <p>Hello ${user.firstName || 'there'},</p>
        <p>Use the link below to reset your Wezen Staffing password. This link expires in 30 minutes.</p>
        <p><a href="${resetUrl}">Reset Password</a></p>
        <p>If you are using the iPhone app, open this link from your phone: <a href="${appResetUrl}">Reset in App</a></p>
        <p>If you did not request this, you can ignore this email.</p>
      `,
      text: [
        'Reset your Wezen Staffing password',
        `Use this link to reset your password. It expires in 30 minutes: ${resetUrl}`,
        `iPhone app reset link: ${appResetUrl}`,
        'If you did not request this, you can ignore this email.',
      ].join('\n'),
    });

    return res.json({ ok: true });
  } catch (error) {
    console.error('POST /api/auth/forgot-password error:', error);
    return res.status(500).json({ error: 'Failed to request password reset' });
  }
  }
);

app.post(
  '/api/auth/reset-password',
  resetPasswordRateLimiter,
  async (req, res) => {
  const parsed = passwordResetConfirmSchema.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  try {
    const tokenHash = hashResetToken(parsed.data.token);

    const reset = await prisma.passwordResetToken.findUnique({
      where: { tokenHash },
      include: { user: true },
    });

    if (!reset || reset.usedAt || reset.expiresAt < new Date()) {
      return res.status(400).json({ error: 'Reset link is invalid or expired.' });
    }

    if (!reset.user.isActive || reset.user.isSystemUser) {
      return res.status(403).json({ error: 'Password cannot be reset for this account.' });
    }

    const passwordHash = await hashPassword(parsed.data.newPassword);

    await prisma.$transaction([
      prisma.user.update({
        where: { id: reset.userId },
        data: { passwordHash },
      }),
      prisma.passwordResetToken.update({
        where: { id: reset.id },
        data: { usedAt: new Date() },
      }),
    ]);

    return res.json({ ok: true });
  } catch (error) {
    console.error('POST /api/auth/reset-password error:', error);
    return res.status(500).json({ error: 'Failed to reset password' });
  }
  }
);

const loginHandler = async (req: express.Request, res: express.Response) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  try {
    const user = await prisma.user.findUnique({
      where: { email: parsed.data.email },
      include: {
        professional: true,
        facilityAdmin: true,
      },
    });

    if (!user?.passwordHash) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    if (!user.isActive) {
      return res.status(403).json({ error: 'This account is inactive.' });
    }

    const valid = await verifyPassword(parsed.data.password, user.passwordHash);

    if (!valid) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    if (!permitsLoginPortal(parsed.data.portal, user.role)) {
      return res.status(403).json({ error: 'Permission denied. Use the login page for your account type.' });
    }

    if (user.role === 'INTERNAL_ADMIN') {
      const setupRequired = !user.totpEnabledAt || !user.totpSecretEncrypted;
      let encryptedSecret = user.totpSecretEncrypted;
      let setup: {
        qrDataUrl: string;
        manualKey: string;
      } | undefined;

      if (setupRequired) {
        const secret = generateTotpSecret();
        encryptedSecret = encryptTotpSecret(secret);
        await prisma.user.update({
          where: { id: user.id },
          data: {
            totpSecretEncrypted: encryptedSecret,
            totpEnabledAt: null,
            totpRecoveryCodesHash: [],
          },
        });
        const uri = createOtpAuthUri(user.email, secret);
        setup = {
          qrDataUrl: await createQrDataUrl(uri),
          manualKey: secret,
        };
      }

      return res.json({
        mfaRequired: true,
        setupRequired,
        challengeToken: signMfaChallenge({
          userId: user.id,
          role: user.role,
          setup: setupRequired,
        }),
        setup,
      });
    }

    const token = signAuthToken({
      userId: user.id,
      role: user.role,
    });

    setAuthCookie(res, token);

    res.json({
      data: {
        userId: user.id,
        role: user.role,
        professionalId: user.professional?.id ?? null,
        facilityId: user.facilityAdmin?.facilityId ?? null,
        token,
      },
    });
  } catch (error) {
    console.error('POST /api/auth/login error:', error);
    res.status(500).json({ error: 'Failed to login' });
  }
};

app.post('/api/auth/login', loginRateLimiter, loginHandler);

app.post(
  '/api/auth/web-login',
  loginRateLimiter,
  async (req, res) => {
    const parsed = webLoginSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Complete the Cloudflare security verification.',
      });
    }

    try {
      const turnstileResult = await verifyTurnstile(
        parsed.data.turnstileToken,
        req.ip,
        'login'
      );

      if (!turnstileResult.success) {
        console.warn('WEB LOGIN BLOCKED turnstile', {
          ip: req.ip,
          hostname: turnstileResult.hostname,
          errors: turnstileResult['error-codes'],
        });
        return res.status(403).json({
          error: 'Security verification failed. Please try again.',
        });
      }

      return loginHandler(req, res);
    } catch (error) {
      console.error('POST /api/auth/web-login verification error:', error);
      return res.status(500).json({
        error: 'Security verification is temporarily unavailable.',
      });
    }
  }
);

app.post(
  '/api/auth/mfa/verify',
  loginRateLimiter,
  async (req, res) => {
    const parsed = mfaVerifySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Enter a valid authenticator or recovery code.' });
    }

    try {
      const challenge = verifyMfaChallenge(parsed.data.challengeToken);
      if (!challenge || challenge.role !== 'INTERNAL_ADMIN') {
        return res.status(401).json({ error: 'The verification session expired. Please sign in again.' });
      }

      const user = await prisma.user.findUnique({
        where: { id: challenge.userId },
        include: {
          professional: true,
          facilityAdmin: true,
        },
      });

      if (
        !user ||
        !user.isActive ||
        user.role !== 'INTERNAL_ADMIN' ||
        !user.totpSecretEncrypted
      ) {
        return res.status(401).json({ error: 'The verification session is no longer valid.' });
      }

      if(challenge.microsoftIdentityId&&!await checkMicrosoftSession(challenge.microsoftIdentityId,challenge.microsoftIdentityVersion||'',user.id))return res.status(403).json({error:'Permission denied. Contact your administrator.'});
      const secret = decryptTotpSecret(user.totpSecretEncrypted);
      let recoveryCodes: string[] | undefined;

      if (challenge.setup) {
        if (!verifyTotp(secret, parsed.data.code)) {
          return res.status(401).json({ error: 'That authenticator code is incorrect. Please try again.' });
        }

        recoveryCodes = generateRecoveryCodes();
        await prisma.user.update({
          where: { id: user.id },
          data: {
            totpEnabledAt: new Date(),
            totpRecoveryCodesHash: recoveryCodes.map(hashRecoveryCode),
          },
        });
      } else {
        const validTotp = verifyTotp(secret, parsed.data.code);
        const usedRecoveryHash = validTotp
          ? null
          : findRecoveryCodeHash(user.totpRecoveryCodesHash, parsed.data.code);

        if (!validTotp && !usedRecoveryHash) {
          return res.status(401).json({ error: 'That authenticator or recovery code is incorrect.' });
        }

        if (usedRecoveryHash) {
          await prisma.user.update({
            where: { id: user.id },
            data: {
              totpRecoveryCodesHash: user.totpRecoveryCodesHash.filter(
                (hash) => hash !== usedRecoveryHash
              ),
            },
          });
        }
      }

      const token = signAuthToken({
        userId: user.id,
        role: user.role,
        ...(challenge.microsoftIdentityId?{microsoftIdentityId:challenge.microsoftIdentityId,microsoftIdentityVersion:challenge.microsoftIdentityVersion}:{}),
      });
      setAuthCookie(res, token);

      return res.json({
        data: {
          userId: user.id,
          role: user.role,
          professionalId: user.professional?.id ?? null,
          facilityId: user.facilityAdmin?.facilityId ?? null,
          token,
        },
        recoveryCodes,
        next:challenge.returnTo,
      });
    } catch (error) {
      console.error('POST /api/auth/mfa/verify error:', error);
      return res.status(500).json({ error: 'Failed to verify authenticator code.' });
    }
  }
);

app.post('/api/auth/logout', async (_req, res) => {
  clearAuthCookie(res);
  res.json({ ok: true });
});

app.get('/api/auth/me', requireAuth, async (req: AuthedRequest, res) => {
  try {
    if (!req.authUser) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const userId = req.authUser.userId;

    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: {
        professional: true,
        facilityAdmin: {
          include: {
            facility: true,
          },
        },
        facilityStaff: {
          include: {
            facility: true,
          },
        },
      },
    });

    if (!user) {
      clearAuthCookie(res);
      return res.status(404).json({ error: 'User not found' });
    }

    if (
      ((user.role === 'FACILITY_ADMIN' &&
        user.facilityAdmin &&
        user.facilityAdmin.facility &&
        !user.facilityAdmin.facility.isActive) ||
        (user.role === 'FACILITY_STAFF' &&
          user.facilityStaff &&
          user.facilityStaff.facility &&
          !user.facilityStaff.facility.isActive))
    ) {
      clearAuthCookie(res);
      return res.status(403).json({
        error: 'Facility access has been deactivated. Please contact Wezen Staffing support.',
      });
    }

    res.json({
      data: {
        userId: user.id,
        email: user.email,
        role: user.role,
        firstName: user.firstName,
        lastName: user.lastName,
        notificationEmail: user.notificationEmail,
        appNotificationsEnabled: user.appNotificationsEnabled,
        professionalId: user.professional?.id ?? null,
        facilityId: user.facilityAdmin?.facilityId ?? user.facilityStaff?.facilityId ?? null,
      },
    });
  } catch (error) {
    console.error('GET /api/auth/me error:', error);
    res.status(500).json({ error: 'Failed to fetch current user' });
  }
});


const createFacilityStaffSchema = z.object({
  email: z.string().email(),
  firstName: z.string().min(1),
  lastName: z.string().min(1),
  password: z.string().min(8),
  title: z.string().optional(),
  notificationEmail: z.string().email().optional().nullable(),
});

const createInternalAdminSchema = z.object({
  email: z.string().email(),
  firstName: z.string().min(1),
  lastName: z.string().min(1),
  password: z.string().min(8),
  notificationEmail: z.string().email().optional().nullable(),
});

app.put('/api/users/me/app-notifications', requireAuth, async (req: AuthedRequest, res) => {
  try {
    const enabled = Boolean(req.body?.enabled);

    const updated = await prisma.user.update({
      where: { id: req.authUser!.userId },
      data: { appNotificationsEnabled: enabled },
      select: {
        id: true,
        appNotificationsEnabled: true,
      },
    });

    res.json({ data: updated });
  } catch (error) {
    console.error('PUT /api/users/me/app-notifications error:', error);
    res.status(500).json({ error: 'Failed to update app notification setting' });
  }
});

app.get('/api/facility/staff', requireRole('FACILITY_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const facilityId = await getFacilityIdForUser(req.authUser!.userId);

    if (!facilityId) {
      return res.status(404).json({ error: 'Facility admin not found' });
    }

    const staff = await prisma.facilityStaff.findMany({
      where: { facilityId },
      include: {
        user: true,
      },
      orderBy: [{ createdAt: 'desc' }],
    });

    res.json({
      data: staff.map((item) => ({
        id: item.id,
        userId: item.userId,
        title: item.title,
        createdAt: item.createdAt,
        email: item.user.email,
        firstName: item.user.firstName,
        lastName: item.user.lastName,
        isActive: item.user.isActive,
        notificationEmail: item.user.notificationEmail,
        appNotificationsEnabled: item.user.appNotificationsEnabled,
      })),
    });
  } catch (error) {
    console.error('GET /api/facility/staff error:', error);
    res.status(500).json({ error: 'Failed to fetch facility staff' });
  }
});

app.post('/api/facility/staff', requireRole('FACILITY_ADMIN'), async (req: AuthedRequest, res) => {
  const parsed = createFacilityStaffSchema.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  try {
    const facilityId = await getFacilityIdForUser(req.authUser!.userId);

    if (!facilityId) {
      return res.status(404).json({ error: 'Facility admin not found' });
    }

    const email = parsed.data.email.toLowerCase().trim();

    const existing = await prisma.user.findUnique({
      where: { email },
    });

    if (existing) {
      return res.status(409).json({ error: 'Email already in use' });
    }

    const passwordHash = await hashPassword(parsed.data.password);

    const user = await prisma.user.create({
      data: {
        email,
        passwordHash,
        role: UserRole.FACILITY_STAFF,
        firstName: parsed.data.firstName,
        lastName: parsed.data.lastName,
        notificationEmail: parsed.data.notificationEmail || null,
        appNotificationsEnabled: true,
        facilityStaff: {
          create: {
            facilityId,
            title: parsed.data.title || 'Scheduler',
          },
        },
      },
      include: {
        facilityStaff: true,
      },
    });

    await sendPasswordSetupEmail({
      userId: user.id,
      email: user.email,
      firstName: user.firstName,
      subject: 'Your Wezen Staffing facility staff account is ready',
      intro: 'A facility staff account has been created for you. Please create your password to log in.',
    });

    res.status(201).json({
      data: {
        id: user.facilityStaff?.id,
        userId: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        title: user.facilityStaff?.title,
        isActive: user.isActive,
        notificationEmail: user.notificationEmail,
        appNotificationsEnabled: user.appNotificationsEnabled,
      },
    });
  } catch (error) {
    console.error('POST /api/facility/staff error:', error);
    res.status(500).json({ error: 'Failed to create facility staff user' });
  }
});

app.put('/api/facility/staff/:staffId/active', requireRole('FACILITY_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const staffId = String(req.params.staffId || '');
    const active = Boolean(req.body?.active);
    const facilityId = await getFacilityIdForUser(req.authUser!.userId);

    if (!facilityId) {
      return res.status(404).json({ error: 'Facility admin not found' });
    }

    const staff = await prisma.facilityStaff.findUnique({
      where: { id: staffId },
    });

    if (!staff || staff.facilityId !== facilityId) {
      return res.status(404).json({ error: 'Facility staff user not found' });
    }

    const updated = await prisma.user.update({
      where: { id: staff.userId },
      data: { isActive: active },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        isActive: true,
      },
    });

    res.json({ data: updated });
  } catch (error) {
    console.error('PUT /api/facility/staff/:staffId/active error:', error);
    res.status(500).json({ error: 'Failed to update facility staff user' });
  }
});

app.delete('/api/facility/staff/:staffId', requireRole('FACILITY_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const staffId = String(req.params.staffId || '');
    const facilityId = await getFacilityIdForUser(req.authUser!.userId);

    if (!facilityId) {
      return res.status(404).json({ error: 'Facility admin not found' });
    }

    const staff = await prisma.facilityStaff.findUnique({
      where: { id: staffId },
    });

    if (!staff || staff.facilityId !== facilityId) {
      return res.status(404).json({ error: 'Facility staff user not found' });
    }

    await prisma.user.delete({
      where: { id: staff.userId },
    });

    res.json({ data: { ok: true } });
  } catch (error) {
    console.error('DELETE /api/facility/staff/:staffId error:', error);
    res.status(500).json({ error: 'Failed to delete facility staff user' });
  }
});

app.get('/api/admin/internal-admins', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const admins = await prisma.user.findMany({
      where: { role: UserRole.INTERNAL_ADMIN },
      orderBy: [{ createdAt: 'desc' }],
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        isActive: true,
        isSystemUser: true,
        notificationEmail: true,
        appNotificationsEnabled: true,
        createdAt: true,
      },
    });

    res.json({ data: admins });
  } catch (error) {
    console.error('GET /api/admin/internal-admins error:', error);
    res.status(500).json({ error: 'Failed to fetch internal admins' });
  }
});

app.put('/api/admin/internal-admins/:userId/active', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    if (!(await requireDefaultInternalAdmin(req, res))) return;
    const userId = String(req.params.userId || '');
    const active = Boolean(req.body?.active);

    if (userId === req.authUser!.userId && !active) {
      return res.status(400).json({ error: 'You cannot disable your own admin account.' });
    }

    const admin = await prisma.user.findUnique({ where: { id: userId } });

    if (!admin || admin.role !== UserRole.INTERNAL_ADMIN) {
      return res.status(404).json({ error: 'Internal admin not found' });
    }

    if (admin.isSystemUser && !active) {
      return res.status(400).json({ error: 'System admin cannot be disabled.' });
    }

    const updated = await prisma.user.update({
      where: { id: userId },
      data: { isActive: active },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        isActive: true,
        isSystemUser: true,
        notificationEmail: true,
        appNotificationsEnabled: true,
      },
    });

    res.json({ data: updated });
  } catch (error) {
    console.error('PUT /api/admin/internal-admins/:userId/active error:', error);
    res.status(500).json({ error: 'Failed to update internal admin' });
  }
});

app.delete('/api/admin/internal-admins/:userId', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    if (!(await requireDefaultInternalAdmin(req, res))) return;
    const userId = String(req.params.userId || '');

    if (userId === req.authUser!.userId) {
      return res.status(400).json({ error: 'You cannot delete your own admin account.' });
    }

    const admin = await prisma.user.findUnique({ where: { id: userId } });

    if (!admin || admin.role !== UserRole.INTERNAL_ADMIN) {
      return res.status(404).json({ error: 'Internal admin not found' });
    }

    if (admin.isSystemUser) {
      return res.status(400).json({ error: 'System admin cannot be deleted.' });
    }

    await prisma.user.delete({ where: { id: userId } });

    res.json({ data: { ok: true } });
  } catch (error) {
    console.error('DELETE /api/admin/internal-admins/:userId error:', error);
    res.status(500).json({ error: 'Failed to delete internal admin' });
  }
});

app.post('/api/admin/internal-admins', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  if (!(await requireDefaultInternalAdmin(req, res))) return;

  const parsed = createInternalAdminSchema.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  try {
    const email = parsed.data.email.toLowerCase().trim();

    const existing = await prisma.user.findUnique({
      where: { email },
    });

    if (existing) {
      return res.status(409).json({ error: 'Email already in use' });
    }

    const passwordHash = await hashPassword(parsed.data.password);

    const user = await prisma.user.create({
      data: {
        email,
        passwordHash,
        role: UserRole.INTERNAL_ADMIN,
        firstName: parsed.data.firstName,
        lastName: parsed.data.lastName,
        notificationEmail: parsed.data.notificationEmail || null,
        appNotificationsEnabled: true,
      },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        role: true,
        isActive: true,
        notificationEmail: true,
        appNotificationsEnabled: true,
      },
    });

    await sendPasswordSetupEmail({
      userId: user.id,
      email: user.email,
      firstName: user.firstName,
      subject: 'Your Wezen Staffing internal admin account is ready',
      intro: 'An internal admin account has been created for you. Please create your password to log in.',
    });

    await createAdminAuditLog({
      actorUserId: req.authUser!.userId,
      action: 'INTERNAL_ADMIN_CREATED',
      entityType: 'User',
      entityId: user.id,
      summary: `Internal admin created ${user.email}`,
      detailsJson: { email: user.email },
    });

    res.status(201).json({ data: user });
  } catch (error) {
    console.error('POST /api/admin/internal-admins error:', error);
    res.status(500).json({ error: 'Failed to create internal admin' });
  }
});


app.get('/api/worker/dashboard', requireRole('PROFESSIONAL'), async (req: AuthedRequest, res) => {
  try {
    const userId = req.authUser!.userId;
    const data = await getWorkerDashboardData(userId);

    if (!data) {
      return res.status(404).json({ error: 'Professional profile not found' });
    }

    res.json({ data });
  } catch (error) {
    console.error('GET /api/worker/dashboard error:', error);
    res.status(500).json({ error: 'Failed to fetch worker dashboard' });
  }
});

app.get('/api/shifts', async (req, res) => {
  try {
    const facilityId = String(req.query.facilityId || '');
    const role = req.query.role as ClinicianRole | undefined;
    const shiftType = req.query.shiftType as ShiftType | undefined;

    const shifts = await prisma.shift.findMany({
    where: {
  ...(facilityId
    ? { facilityId }
    : { status: ShiftStatus.OPEN }),
  ...(role ? { role } : {}),
  ...(shiftType ? { shiftType } : {}),
},
   include: {
    facility: true,
    requests: {
      select: {
        status: true,
      },
    },
    _count: {
      select: { requests: true },
    },
  },
  orderBy: [{ date: 'asc' }, { createdAt: 'desc' }],
});

const data = shifts.map((shift) => {
  const totalRequests = shift._count.requests;

  const approvedCount = shift.requests
    ? shift.requests.filter((request) => request.status === 'APPROVED').length
    : 0;

  const pendingCount = shift.requests
    ? shift.requests.filter(
        (request) =>
          request.status === 'REQUESTED' || request.status === 'UNDER_REVIEW'
      ).length
    : 0;

  const workersNeeded = shift.workersNeeded;

  let fillStatus: 'OPEN' | 'PARTIAL' | 'FILLED' = 'OPEN';
  if (approvedCount > 0 && approvedCount < workersNeeded) {
    fillStatus = 'PARTIAL';
  }
  if (approvedCount >= workersNeeded) {
    fillStatus = 'FILLED';
  }

  return {
    id: shift.id,
    role: shift.role,
    facilityId: shift.facilityId,
    facilityName: shift.facility.name,
    city: shift.facility.city,
    state: shift.facility.state,
    distanceMiles: 0,
    shiftType: shift.shiftType,
    date: shift.date,
    time: `${shift.startTimeLabel} - ${shift.endTimeLabel}`,
    payRateLabel: shift.payRateCents
      ? `$${(shift.payRateCents / 100).toFixed(2)}/hr`
      : 'Rate not listed',
    applicants: totalRequests,
    workersNeeded,
    fillCount: approvedCount,
    pendingCount,
    fillStatus,
    fillLabel: `${approvedCount}/${workersNeeded} filled`,
    status: shift.status,
  };
});
    res.json({ data });
  } catch (error) {
    console.error('GET /api/shifts error:', error);
    res.status(500).json({ error: 'Failed to fetch shifts' });
  }
});

const createShiftSchema = z.object({
  facilityId: z.string().min(1),
  role: z.nativeEnum(ClinicianRole),
  shiftType: z.nativeEnum(ShiftType),
  date: z.string().min(1),
  startTimeLabel: z.string().optional(),
  endTimeLabel: z.string().optional(),
  workersNeeded: z.number().int().positive(),
  specialInstructions: z.string().optional(),
  payRateCents: z.number().int().nonnegative().optional(),
  visibility: z.enum(['PUBLIC', 'INVITE_ONLY']).optional(),
});

app.post('/api/shifts', requireRole('FACILITY_ADMIN', 'FACILITY_STAFF'), async (req: AuthedRequest, res) => {
  const parsed = createShiftSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  try {
    const userId = req.authUser!.userId;
    const facilityId = await getFacilityIdForUser(userId);

    if (!facilityId) {
      return res.status(404).json({ error: 'Facility admin not found' });
    }

    const facilityStatus = await ensureFacilityIsActive(facilityId);
    if (!facilityStatus.ok) {
      clearAuthCookie(res);
      return res.status(403).json({ error: facilityStatus.error });
    }

    const facility = await prisma.facility.findUnique({
  where: { id: facilityId },
  select: {
    id: true,
    defaultCnaRateCents: true,
    defaultLvnRateCents: true,
    defaultRnRateCents: true,
    allowRateOverride: true,
    defaultAmStartTimeLabel: true,
    defaultAmEndTimeLabel: true,
    defaultPmStartTimeLabel: true,
    defaultPmEndTimeLabel: true,
    defaultNocStartTimeLabel: true,
    defaultNocEndTimeLabel: true,
  },
});

if (!facility) {
  return res.status(404).json({ error: 'Facility not found' });
}

let resolvedPayRateCents: number | undefined = undefined;

if (parsed.data.role === 'CNA') {
  resolvedPayRateCents = facility.defaultCnaRateCents ?? undefined;
} else if (parsed.data.role === 'LVN') {
  resolvedPayRateCents = facility.defaultLvnRateCents ?? undefined;
} else if (parsed.data.role === 'RN') {
  resolvedPayRateCents = facility.defaultRnRateCents ?? undefined;
}

if (facility.allowRateOverride && parsed.data.payRateCents != null) {
  resolvedPayRateCents = parsed.data.payRateCents;
}

    const defaultTimesByShiftType = {
      AM: {
        start: facility.defaultAmStartTimeLabel || '7:00 AM',
        end: facility.defaultAmEndTimeLabel || '3:30 PM',
      },
      PM: {
        start: facility.defaultPmStartTimeLabel || '3:00 PM',
        end: facility.defaultPmEndTimeLabel || '11:30 PM',
      },
      NOC: {
        start: facility.defaultNocStartTimeLabel || '11:00 PM',
        end: facility.defaultNocEndTimeLabel || '7:30 AM',
      },
    } as const;

    const defaultTimes = defaultTimesByShiftType[parsed.data.shiftType];

    const shift = await prisma.shift.create({
      data: {
        facilityId,
        role: parsed.data.role,
        shiftType: parsed.data.shiftType,
        date: new Date(`${parsed.data.date}T12:00:00.000Z`),
        startTimeLabel: parsed.data.startTimeLabel || defaultTimes.start,
        endTimeLabel: parsed.data.endTimeLabel || defaultTimes.end,
        workersNeeded: parsed.data.workersNeeded,
        specialInstructions: parsed.data.specialInstructions,
        payRateCents: resolvedPayRateCents,
        status: parsed.data.visibility === 'INVITE_ONLY' ? 'INVITE_ONLY' : 'OPEN',
      },
    });

    if (shift.status === 'OPEN') {
    try {
      const facilityForAlerts = await prisma.facility.findUnique({
        where: { id: facilityId },
        select: {
          name: true,
          city: true,
          state: true,
          zipCode: true,
          latitude: true,
          longitude: true,
        },
      });

      if (facilityForAlerts) {
        const workers = await prisma.professionalProfile.findMany({
          where: {
            approvedByWezen: true,
            role: parsed.data.role,
            openShiftAlertsEnabled: true,
          },
          select: {
            id: true,
            city: true,
            state: true,
            zipCode: true,
            latitude: true,
            longitude: true,
            openShiftAlertRadiusMiles: true,
            user: {
              select: {
                email: true,
                firstName: true,
                lastName: true,
              },
            },
          },
        });

        const zipCoordinates: Record<string, { latitude: number; longitude: number }> = {
          '94550': { latitude: 37.6819, longitude: -121.7680 },
          '95128': { latitude: 37.3169, longitude: -121.9364 },
          '95126': { latitude: 37.3305, longitude: -121.9168 },
          '95125': { latitude: 37.2958, longitude: -121.8950 },
          '95129': { latitude: 37.3058, longitude: -122.0007 },
          '94551': { latitude: 37.7397, longitude: -121.7403 },
          '94566': { latitude: 37.6506, longitude: -121.8747 },
          '94568': { latitude: 37.7161, longitude: -121.9107 },
          '94588': { latitude: 37.6879, longitude: -121.8916 },
        };

        function zip5(value?: string | null) {
          return String(value || '').trim().slice(0, 5);
        }

        const matchingWorkers = workers.filter((worker) => {
          const radius = worker.openShiftAlertRadiusMiles ?? 50;

          if (
            worker.latitude != null &&
            worker.longitude != null &&
            facilityForAlerts.latitude != null &&
            facilityForAlerts.longitude != null
          ) {
            const distance = calculateDistanceMiles(
              worker.latitude,
              worker.longitude,
              facilityForAlerts.latitude,
              facilityForAlerts.longitude
            );

            return distance <= radius;
          }

          const workerZip = zip5(worker.zipCode);
          const facilityZip = zip5(facilityForAlerts.zipCode);

          if (workerZip && facilityZip && workerZip === facilityZip) {
            return true;
          }

          const workerZipCoord = zipCoordinates[workerZip];
          const facilityZipCoord = zipCoordinates[facilityZip];

          if (workerZipCoord && facilityZipCoord) {
            const distance = calculateDistanceMiles(
              workerZipCoord.latitude,
              workerZipCoord.longitude,
              facilityZipCoord.latitude,
              facilityZipCoord.longitude
            );

            return distance <= radius;
          }

          const workerCity = String(worker.city || '').trim().toLowerCase();
          const facilityCity = String(facilityForAlerts.city || '').trim().toLowerCase();
          const workerState = String(worker.state || '').trim().toLowerCase();
          const facilityState = String(facilityForAlerts.state || '').trim().toLowerCase();

          return Boolean(workerCity && facilityCity && workerState && facilityState &&
            workerCity === facilityCity && workerState === facilityState);
        });

        const alertMessage = `${facilityForAlerts.name} posted a ${parsed.data.role} ${parsed.data.shiftType} shift on ${parsed.data.date} from ${parsed.data.startTimeLabel} to ${parsed.data.endTimeLabel}.`;

        console.log('Open shift alert matching workers:', {
          shiftId: shift.id,
          facilityName: facilityForAlerts.name,
          role: parsed.data.role,
          matchingWorkerCount: matchingWorkers.length,
        });

        await Promise.all(
          matchingWorkers.map(async (worker) => {
            await createWorkerNotification({
              professionalId: worker.id,
              type: 'GENERAL',
              title: 'New shift opened near you',
              message: alertMessage,
            });

            if (worker.user.email) {
              try {
                await sendEmail({
                  to: worker.user.email,
                  subject: `New ${parsed.data.role} shift near you`,
                  html: `
                    <h2>New shift opened near you</h2>
                    <p>${alertMessage}</p>
                    <p>Please log in to Wezen Staffing to review and request this shift.</p>
                  `,
                  text: [
                    'New shift opened near you',
                    alertMessage,
                    'Please log in to Wezen Staffing to review and request this shift.',
                  ].join('\n'),
                });
              } catch (emailError) {
                console.error('Open shift worker email failed:', emailError);
              }
            }
          })
        );
      }
    } catch (notificationError) {
      console.error('Open shift worker notification failed:', notificationError);
    }
    }

    res.status(201).json({ data: shift });
  } catch (error) {
    console.error('POST /api/shifts error:', error);
    res.status(500).json({ error: 'Failed to create shift' });
  }
});
const requestShiftSchema = z.object({
  shiftId: z.string().min(1),
});



const facilityWorkerSearchSchema = z.object({
  q: z.string().trim().optional(),
  role: z.nativeEnum(ClinicianRole).optional(),
});


function availabilityDateRange(startDateRaw: string, endDateRaw?: string) {
  const start = new Date(`${startDateRaw}T12:00:00.000Z`);
  const end = endDateRaw ? new Date(`${endDateRaw}T12:00:00.000Z`) : start;

  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) {
    return [];
  }

  const dates: string[] = [];
  const current = new Date(start);

  while (current <= end) {
    dates.push(current.toISOString().slice(0, 10));
    current.setUTCDate(current.getUTCDate() + 1);
  }

  return dates;
}

function cleanShiftTypes(value: unknown) {
  const raw = Array.isArray(value)
    ? value
    : String(value || '')
        .split(',')
        .map((item) => item.trim());

  return raw.filter((item): item is 'AM' | 'PM' | 'NOC' =>
    item === 'AM' || item === 'PM' || item === 'NOC'
  );
}

app.get('/api/worker/availability', requireRole('PROFESSIONAL'), async (req: AuthedRequest, res) => {
  try {
    const professionalId = await getProfessionalProfileIdForUser(req.authUser!.userId);

    if (!professionalId) {
      return res.status(404).json({ error: 'Professional profile not found' });
    }

    const startDate = String(req.query.startDate || '');
    const endDate = String(req.query.endDate || startDate || '');

    if (!startDate) {
      return res.status(400).json({ error: 'startDate is required' });
    }

    const rows = await prisma.$queryRawUnsafe<any[]>(
      `
      SELECT id, "professionalId", to_char(date, 'YYYY-MM-DD') AS date, "shiftType", note, "createdAt", "updatedAt"
      FROM "WorkerAvailability"
      WHERE "professionalId" = $1
        AND date >= $2::date
        AND date <= $3::date
      ORDER BY date ASC, "shiftType" ASC
      `,
      professionalId,
      startDate,
      endDate
    );

    res.json({ data: rows });
  } catch (error) {
    console.error('GET /api/worker/availability error:', error);
    res.status(500).json({ error: 'Failed to fetch availability' });
  }
});



app.get('/api/admin/workers/:professionalId/availability', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const professionalId = String(req.params.professionalId || '');
    const startDate = String(req.query.startDate || '');
    const endDate = String(req.query.endDate || startDate || '');

    if (!professionalId) {
      return res.status(400).json({ error: 'professionalId is required' });
    }

    if (!startDate) {
      return res.status(400).json({ error: 'startDate is required' });
    }

    const rows = await prisma.$queryRawUnsafe<any[]>(
      `
      SELECT
        id,
        "professionalId",
        to_char(date, 'YYYY-MM-DD') AS date,
        "shiftType",
        note,
        "createdAt",
        "updatedAt"
      FROM "WorkerAvailability"
      WHERE "professionalId" = $1
        AND date >= $2::date
        AND date <= $3::date
      ORDER BY date ASC, "shiftType" ASC
      `,
      professionalId,
      startDate,
      endDate
    );

    return res.json({ data: rows });
  } catch (error) {
    console.error('GET /api/admin/workers/:professionalId/availability error:', error);
    return res.status(500).json({ error: 'Failed to fetch worker availability' });
  }
});


app.put('/api/worker/availability', requireRole('PROFESSIONAL'), async (req: AuthedRequest, res) => {
  try {
    const professionalId = await getProfessionalProfileIdForUser(req.authUser!.userId);

    if (!professionalId) {
      return res.status(404).json({ error: 'Professional profile not found' });
    }

    const startDate = String(req.body?.startDate || '');
    const endDate = String(req.body?.endDate || startDate || '');
    const datesInRange = availabilityDateRange(startDate, endDate);

    if (!datesInRange.length) {
      return res.status(400).json({ error: 'Valid startDate and endDate are required' });
    }

    const items = Array.isArray(req.body?.items) ? req.body.items : [];

    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        `
        DELETE FROM "WorkerAvailability"
        WHERE "professionalId" = $1
          AND date >= $2::date
          AND date <= $3::date
        `,
        professionalId,
        startDate,
        endDate
      );

      for (const item of items) {
        const date = String(item?.date || '');
        if (!datesInRange.includes(date)) continue;

        const shiftTypes = cleanShiftTypes(item?.shiftTypes || item?.shiftType);
        const note = item?.note ? String(item.note) : null;

        for (const shiftType of shiftTypes) {
          await tx.$executeRawUnsafe(
            `
            INSERT INTO "WorkerAvailability" ("id", "professionalId", date, "shiftType", note, "createdAt", "updatedAt")
            VALUES ($1, $2, $3::date, $4, $5, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
            ON CONFLICT ("professionalId", date, "shiftType")
            DO UPDATE SET note = EXCLUDED.note, "updatedAt" = CURRENT_TIMESTAMP
            `,
            `avail_${randomBytes(12).toString('hex')}`,
            professionalId,
            date,
            shiftType,
            note
          );
        }
      }
    });

    const rows = await prisma.$queryRawUnsafe<any[]>(
      `
      SELECT id, "professionalId", to_char(date, 'YYYY-MM-DD') AS date, "shiftType", note, "createdAt", "updatedAt"
      FROM "WorkerAvailability"
      WHERE "professionalId" = $1
        AND date >= $2::date
        AND date <= $3::date
      ORDER BY date ASC, "shiftType" ASC
      `,
      professionalId,
      startDate,
      endDate
    );

    res.json({ data: rows });
  } catch (error) {
    console.error('PUT /api/worker/availability error:', error);
    res.status(500).json({ error: 'Failed to save availability' });
  }

app.get('/api/admin/workers/:professionalId/availability', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const professionalId = String(req.params.professionalId || '');
    const startDate = String(req.query.startDate || '');
    const endDate = String(req.query.endDate || startDate || '');

    if (!professionalId) {
      return res.status(400).json({ error: 'professionalId is required' });
    }

    if (!startDate) {
      return res.status(400).json({ error: 'startDate is required' });
    }

    const worker = await prisma.professionalProfile.findUnique({
      where: { id: professionalId },
      include: {
        user: {
          select: {
            firstName: true,
            lastName: true,
            email: true,
          },
        },
      },
    });

    if (!worker) {
      return res.status(404).json({ error: 'Worker not found' });
    }

    const rows = await prisma.$queryRawUnsafe<any[]>(
      `
      SELECT
        id,
        "professionalId",
        to_char(date, 'YYYY-MM-DD') AS date,
        "shiftType",
        note,
        "createdAt",
        "updatedAt"
      FROM "WorkerAvailability"
      WHERE "professionalId" = $1
        AND date >= $2::date
        AND date <= $3::date
      ORDER BY date ASC, "shiftType" ASC
      `,
      professionalId,
      startDate,
      endDate
    );

    return res.json({
      data: {
        professional: {
          id: professionalId,
          firstName: worker.user.firstName,
          lastName: worker.user.lastName,
          email: worker.user.email,
          role: worker.role,
        },
        availability: rows,
      },
    });
  } catch (error) {
    console.error('GET /api/admin/workers/:professionalId/availability error:', error);
    return res.status(500).json({ error: 'Failed to fetch worker availability' });
  }
});

});

async function findAvailableWorkers(req: AuthedRequest, res: any, scope: 'facility' | 'admin') {
  try {
    const startDate = String(req.query.startDate || '');
    const endDate = String(req.query.endDate || startDate || '');
    const role = String(req.query.role || '');
    const q = String(req.query.q || '').trim();
    const shiftTypes = cleanShiftTypes(req.query.shiftTypes || req.query.shiftType);

    const datesInRange = availabilityDateRange(startDate, endDate);

    if (!datesInRange.length) {
      return res.status(400).json({ error: 'Valid startDate and endDate are required' });
    }

    if (!shiftTypes.length) {
      return res.status(400).json({ error: 'At least one shiftType is required' });
    }

    let facilityId = '';

    if (scope === 'facility') {
      facilityId = await getFacilityIdForUser(req.authUser!.userId) || '';

      if (!facilityId) {
        return res.status(404).json({ error: 'Facility admin not found' });
      }

      const facilityStatus = await ensureFacilityIsActive(facilityId);
      if (!facilityStatus.ok) {
        clearAuthCookie(res);
        return res.status(403).json({ error: facilityStatus.error });
      }
    }

    const params: any[] = [startDate, endDate, shiftTypes];
    const where: string[] = [
      `wa.date >= $1::date`,
      `wa.date <= $2::date`,
      `wa."shiftType" = ANY($3::text[])`,
      `p."approvedByWezen" = true`,
      `u."isActive" = true`,
      `u."isSystemUser" = false`,
    ];

    if (scope === 'facility' && facilityId) {
      params.push(facilityId);
      const facilityParam = params.length;

      where.push(`
        NOT EXISTS (
          SELECT 1
          FROM "ShiftInvitation" si
          JOIN "Shift" s ON s.id = si."shiftId"
          WHERE si."professionalId" = p.id
            AND si."facilityId" = $${facilityParam}
            AND s."facilityId" = $${facilityParam}
            AND s.date::date = wa.date::date
            AND s."shiftType"::text = wa."shiftType"::text
            AND s.status::text <> 'CANCELLED'
            AND si.status IN ('SENT', 'ACCEPTED', 'DECLINED')
        )
      `);

      where.push(`
        NOT EXISTS (
          SELECT 1
          FROM "ShiftRequest" sr
          JOIN "Shift" s ON s.id = sr."shiftId"
          WHERE sr."professionalId" = p.id
            AND s."facilityId" = $${facilityParam}
            AND s.date::date = wa.date::date
            AND s."shiftType"::text = wa."shiftType"::text
            AND s.status::text <> 'CANCELLED'
            AND sr.status::text IN ('REQUESTED', 'UNDER_REVIEW', 'APPROVED', 'CANCELLATION_REQUESTED')
        )
      `);
    }

    if (role && ['CNA', 'LVN', 'RN'].includes(role)) {
      params.push(role);
      where.push(`p.role = $${params.length}`);
    }

    if (q) {
      params.push(`%${q}%`);
      where.push(`(
        u.email ILIKE $${params.length}
        OR u."firstName" ILIKE $${params.length}
        OR u."lastName" ILIKE $${params.length}
        OR CONCAT_WS(' ', u."firstName", u."lastName") ILIKE $${params.length}
      )`);
    }

    const rows = await prisma.$queryRawUnsafe<any[]>(
      `
      SELECT
        p.id,
        u."firstName",
        u."lastName",
        u.email,
        p.role,
        p.city,
        p.state,
        COUNT(DISTINCT wa.date)::int AS "availableDateCount",
        json_agg(
          json_build_object(
            'id', wa.id,
            'date', to_char(wa.date, 'YYYY-MM-DD'),
            'shiftType', wa."shiftType",
            'note', wa.note
          )
          ORDER BY wa.date ASC, wa."shiftType" ASC
        ) AS availabilities
      FROM "WorkerAvailability" wa
      JOIN "ProfessionalProfile" p ON p.id = wa."professionalId"
      JOIN "User" u ON u.id = p."userId"
      WHERE ${where.join(' AND ')}
      GROUP BY p.id, u."firstName", u."lastName", u.email, p.role, p.city, p.state
      HAVING COUNT(DISTINCT wa.date) > 0
      ORDER BY u."lastName" ASC NULLS LAST, u."firstName" ASC NULLS LAST, u.email ASC
      `,
      ...params
    );

    res.json({ data: rows });
  } catch (error) {
    console.error(`${scope} available workers error:`, error);
    res.status(500).json({ error: 'Failed to fetch available workers' });
  }
}

app.get('/api/facility/available-workers', requireRole('FACILITY_ADMIN', 'FACILITY_STAFF'), async (req: AuthedRequest, res) => {
  try {
    const criteria = {
      startDate: String(req.query.startDate || ''),
      endDate: String(req.query.endDate || req.query.startDate || ''),
      role: String(req.query.role || 'CNA'),
      shiftTypes: cleanShiftTypes(req.query.shiftTypes || req.query.shiftType),
      q: String(req.query.q || '').trim(),
    };
    const pool = parseWorkerPool(req.query.workerPool);
    if (!pool || !validAvailabilityCriteria(criteria)) {
      return res.status(400).json({ error: 'Choose valid dates (up to one year), a role, shift types, and worker pool.' });
    }
    // Never trust a caller-supplied facility ID.
    const facilityId = await getFacilityIdForUser(req.authUser!.userId);
    if (!facilityId) return res.status(404).json({ error: 'Facility account not found' });
    const status = await ensureFacilityIsActive(facilityId);
    if (!status.ok) {
      clearAuthCookie(res);
      return res.status(403).json({ error: status.error });
    }
    const result = await findFacilityAvailability(
      (sql, ...params) => prisma.$queryRawUnsafe(sql, ...params), facilityId, criteria, pool
    );
    return res.json(result);
  } catch (error) {
    console.error('GET /api/facility/available-workers error:', error);
    return res.status(500).json({ error: 'Failed to fetch available workers' });
  }
});

app.get('/api/admin/available-workers', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  return findAvailableWorkers(req, res, 'admin');
});



app.post('/api/facility/availability-invitations', requireRole('FACILITY_ADMIN', 'FACILITY_STAFF'), async (req: AuthedRequest, res) => {
  try {
    const userId = req.authUser!.userId;
    const facilityId = await getFacilityIdForUser(userId);

    if (!facilityId) {
      return res.status(404).json({ error: 'Facility admin not found' });
    }

    const facilityStatus = await ensureFacilityIsActive(facilityId);
    if (!facilityStatus.ok) {
      clearAuthCookie(res);
      return res.status(403).json({ error: facilityStatus.error });
    }

    const startDate = String(req.body?.startDate || '');
    const endDate = String(req.body?.endDate || startDate || '');
    const role = String(req.body?.role || '');
    const shiftTypes = cleanShiftTypes(req.body?.shiftTypes || req.body?.shiftType);
    const professionalIds = Array.isArray(req.body?.professionalIds)
      ? req.body.professionalIds.map((id: unknown) => String(id)).filter(Boolean)
      : [];
    const availabilityIds = Array.isArray(req.body?.availabilityIds)
      ? req.body.availabilityIds.map((id: unknown) => String(id)).filter(Boolean)
      : [];
    const message = String(req.body?.message || '').trim() || null;
    const workersNeeded = Number(req.body?.workersNeeded ?? 1);
    const pool = parseWorkerPool(req.body?.workerPool);
    const criteria = { startDate, endDate, role, shiftTypes };
    if (!pool || !validAvailabilityCriteria(criteria) || !Number.isInteger(workersNeeded) || workersNeeded < 1) {
      return res.status(400).json({ error: 'Choose valid dates, a role, shift types, worker pool, and a whole number of workers.' });
    }

    const dates = availabilityDateRange(startDate, endDate);

    if (!dates.length) {
      return res.status(400).json({ error: 'Valid startDate and endDate are required' });
    }

    if (!['CNA', 'LVN', 'RN'].includes(role)) {
      return res.status(400).json({ error: 'Valid role is required' });
    }

    if (!shiftTypes.length) {
      return res.status(400).json({ error: 'At least one shift type is required' });
    }

    if (!professionalIds.length && !availabilityIds.length) {
      return res.status(400).json({ error: 'Select at least one worker or availability slot' });
    }

    const facility = await prisma.facility.findUnique({
      where: { id: facilityId },
      select: {
        id: true,
        name: true,
        defaultCnaRateCents: true,
        defaultLvnRateCents: true,
        defaultRnRateCents: true,
        allowRateOverride: true,
        defaultAmStartTimeLabel: true,
        defaultAmEndTimeLabel: true,
        defaultPmStartTimeLabel: true,
        defaultPmEndTimeLabel: true,
        defaultNocStartTimeLabel: true,
        defaultNocEndTimeLabel: true,
      },
    });

    if (!facility) {
      return res.status(404).json({ error: 'Facility not found' });
    }

    const eligible = await findFacilityAvailability(
      (sql, ...params) => prisma.$queryRawUnsafe(sql, ...params), facilityId, criteria, pool
    );
    const selectionError = validateAvailabilitySelection(eligible, pool, professionalIds, availabilityIds);
    if (selectionError) return res.status(409).json({ error: selectionError });
    const selectedAvailabilities = eligible.data.flatMap((worker) => worker.availabilities
      .filter((slot) => availabilityIds.length ? availabilityIds.includes(slot.id) : professionalIds.includes(worker.id))
      .map((slot) => ({ id: slot.id, professionalId: worker.id, date: new Date(`${slot.date}T12:00:00.000Z`), shiftType: slot.shiftType })));
    if (!selectedAvailabilities.length) {
      return res.status(409).json({ error: 'No eligible availability remains. Search again.' });
    }

    const effectiveProfessionalIds = availabilityIds.length
      ? [...new Set(selectedAvailabilities.map((item) => item.professionalId))]
      : professionalIds;

    const workers = await prisma.professionalProfile.findMany({
      where: {
        id: { in: effectiveProfessionalIds },
        approvedByWezen: true,
        role: role as any,
        user: {
          isActive: true,
          isSystemUser: false,
        },
      },
      include: { user: true },
    });

    if (!workers.length) {
      return res.status(404).json({ error: 'No eligible workers found' });
    }

    const defaultTimesByShiftType = {
      AM: {
        start: facility.defaultAmStartTimeLabel || '7:00 AM',
        end: facility.defaultAmEndTimeLabel || '3:30 PM',
      },
      PM: {
        start: facility.defaultPmStartTimeLabel || '3:00 PM',
        end: facility.defaultPmEndTimeLabel || '11:30 PM',
      },
      NOC: {
        start: facility.defaultNocStartTimeLabel || '11:00 PM',
        end: facility.defaultNocEndTimeLabel || '7:30 AM',
      },
    } as const;

    let payRateCents: number | undefined = undefined;
    if (role === 'CNA') payRateCents = facility.defaultCnaRateCents ?? undefined;
    if (role === 'LVN') payRateCents = facility.defaultLvnRateCents ?? undefined;
    if (role === 'RN') payRateCents = facility.defaultRnRateCents ?? undefined;

    const created: Array<{ shiftId: string; date: string; shiftType: string; invitationCount: number }> = [];

    const slots = selectedAvailabilities.map((item) => ({
      date: item.date.toISOString().slice(0, 10),
      shiftType: item.shiftType as 'AM' | 'PM' | 'NOC',
      professionalIds: [item.professionalId],
    }));

    for (const slot of slots) {
      const date = slot.date;
      const shiftType = slot.shiftType;
      const times = defaultTimesByShiftType[shiftType];
      const shiftDate = new Date(`${date}T12:00:00.000Z`);

      const duplicateInvite = await prisma.shiftInvitation.findFirst({
        where: {
          facilityId,
          professionalId: { in: slot.professionalIds },
          status: { in: ['SENT', 'ACCEPTED', 'DECLINED'] },
          shift: {
            facilityId,
            date: shiftDate,
            shiftType: shiftType as any,
            status: { not: 'CANCELLED' },
          },
        },
        include: {
          professional: { include: { user: true } },
        },
      });

      if (duplicateInvite) {
        const workerName =
          [duplicateInvite.professional.user.firstName, duplicateInvite.professional.user.lastName].filter(Boolean).join(' ') ||
          duplicateInvite.professional.user.email ||
          'This worker';

        return res.status(409).json({
          error: `${workerName} already has an invitation for ${role} ${shiftType} on ${date}.`,
        });
      }

      const duplicateRequest = await prisma.shiftRequest.findFirst({
        where: {
          professionalId: { in: slot.professionalIds },
          status: { in: ['REQUESTED', 'UNDER_REVIEW', 'APPROVED', 'CANCELLATION_REQUESTED'] },
          shift: {
            facilityId,
            date: shiftDate,
            shiftType: shiftType as any,
            status: { not: 'CANCELLED' },
          },
        },
        include: {
          professional: { include: { user: true } },
        },
      });

      if (duplicateRequest) {
        const workerName =
          [duplicateRequest.professional.user.firstName, duplicateRequest.professional.user.lastName].filter(Boolean).join(' ') ||
          duplicateRequest.professional.user.email ||
          'This worker';

        return res.status(409).json({
          error: `${workerName} already has an active request/approval for ${role} ${shiftType} on ${date}.`,
        });
      }

        const shift = await prisma.shift.create({
          data: {
            facilityId,
            role: role as any,
            shiftType: shiftType as any,
            date: shiftDate,
            startTimeLabel: times.start,
            endTimeLabel: times.end,
            workersNeeded,
            specialInstructions: message || undefined,
            payRateCents,
            status: 'INVITE_ONLY',
          },
        });

        let invitationCount = 0;

        for (const worker of workers.filter((item) => slot.professionalIds.includes(item.id))) {
          const invitation = await prisma.shiftInvitation.upsert({
            where: {
              shiftId_professionalId: {
                shiftId: shift.id,
                professionalId: worker.id,
              },
            },
            update: {
              status: 'SENT',
              message,
              respondedAt: null,
            },
            create: {
              shiftId: shift.id,
              professionalId: worker.id,
              facilityId,
              status: 'SENT',
              message,
            },
          });

          invitationCount += 1;

          const inviteMessage = `${facility.name} invited you to a ${role} ${shiftType} shift on ${date} from ${times.start} to ${times.end}.`;

          await createWorkerNotification({
            professionalId: worker.id,
            type: 'GENERAL',
            title: 'Shift invitation',
            message: message ? `${inviteMessage} Message: ${message}` : inviteMessage,
          });

          if (worker.user.email) {
            try {
              await sendEmail({
                to: worker.user.email,
                subject: `Shift invitation from ${facility.name}`,
                html: `
                  <h2>Shift invitation</h2>
                  <p>${inviteMessage}</p>
                  ${message ? `<p><strong>Message:</strong> ${message}</p>` : ''}
                  <p>
                    <a href="https://wezenstaffing.com/worker/shifts?invitationId=${invitation.id}" style="display:inline-block;padding:12px 18px;background:#0891b2;color:white;text-decoration:none;border-radius:999px;font-weight:bold;">Accept / Decline Invitation</a>
                  </p>
                `,
                text: [
                  'Shift invitation',
                  inviteMessage,
                  message ? `Message: ${message}` : '',
                  `Open this link to accept or decline: https://wezenstaffing.com/worker/shifts?invitationId=${invitation.id}`,
                ].filter(Boolean).join('\n'),
              });
            } catch (emailError) {
              console.error('Availability invitation email failed:', emailError);
            }
          }
        }

        created.push({ shiftId: shift.id, date, shiftType, invitationCount });
    }

    return res.status(201).json({ data: created });
  } catch (error) {
    console.error('POST /api/facility/availability-invitations error:', error);
    return res.status(500).json({ error: 'Failed to invite available workers' });
  }
});


app.get('/api/facility/workers/search', requireRole('FACILITY_ADMIN'), async (req: AuthedRequest, res) => {
  const parsed = facilityWorkerSearchSchema.safeParse({
    q: req.query.q,
    role: req.query.role,
  });

  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  try {
    const userId = req.authUser!.userId;
    const facilityId = await getFacilityIdForUser(userId);

    if (!facilityId) {
      return res.status(404).json({ error: 'Facility admin not found' });
    }

    const search = String(parsed.data.q || '').trim();

    const workers = await prisma.professionalProfile.findMany({
      where: {
        approvedByWezen: true,
        ...(parsed.data.role ? { role: parsed.data.role } : {}),
        user: {
          isActive: true,
          isSystemUser: false,
          ...(search
            ? {
                OR: [
                  { firstName: { contains: search, mode: 'insensitive' } },
                  { lastName: { contains: search, mode: 'insensitive' } },
                  { email: { contains: search, mode: 'insensitive' } },
                ],
              }
            : {}),
        },
      },
      include: {
        user: true,
      },
      orderBy: [{ updatedAt: 'desc' }],
      take: 50,
    });

    res.json({
      data: workers.map((worker) => ({
        id: worker.id,
        role: worker.role,
        firstName: worker.user.firstName,
        lastName: worker.user.lastName,
        email: worker.user.email,
        city: worker.city,
        state: worker.state,
        zipCode: worker.zipCode,
        openShiftAlertsEnabled: worker.openShiftAlertsEnabled,
      })),
    });
  } catch (error) {
    console.error('GET /api/facility/workers/search error:', error);
    res.status(500).json({ error: 'Failed to search workers' });
  }
});

const createShiftInvitationsSchema = z.object({
  professionalIds: z.array(z.string().min(1)).min(1),
  message: z.string().trim().optional(),
});

app.post('/api/shifts/:id/invitations', requireRole('FACILITY_ADMIN'), async (req: AuthedRequest, res) => {
  const parsed = createShiftInvitationsSchema.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  try {
    const shiftId = String(req.params.id || '');
    const userId = req.authUser!.userId;
    const facilityId = await getFacilityIdForUser(userId);

    if (!facilityId) {
      return res.status(404).json({ error: 'Facility admin not found' });
    }

    const shift = await prisma.shift.findUnique({
      where: { id: shiftId },
      include: { facility: true },
    });

    if (!shift) {
      return res.status(404).json({ error: 'Shift not found' });
    }

    if (shift.facilityId !== facilityId) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    if (!['OPEN', 'INVITE_ONLY'].includes(shift.status)) {
      return res.status(400).json({ error: 'Only open or invite-only shifts can have invitations.' });
    }

    const workers = await prisma.professionalProfile.findMany({
      where: {
        id: { in: parsed.data.professionalIds },
        approvedByWezen: true,
        role: shift.role,
        user: {
          isActive: true,
          isSystemUser: false,
        },
      },
      include: { user: true },
    });

    const created = [];

    for (const worker of workers) {
      const invitation = await prisma.shiftInvitation.upsert({
        where: {
          shiftId_professionalId: {
            shiftId,
            professionalId: worker.id,
          },
        },
        update: {
          status: 'SENT',
          message: parsed.data.message || null,
          respondedAt: null,
        },
        create: {
          shiftId,
          professionalId: worker.id,
          facilityId,
          status: 'SENT',
          message: parsed.data.message || null,
        },
      });

      created.push(invitation);

      const inviteMessage = `${shift.facility.name} invited you to a ${shift.role} ${shift.shiftType} shift on ${shift.date.toISOString().split('T')[0]} from ${shift.startTimeLabel} to ${shift.endTimeLabel}.`;

      await createWorkerNotification({
        professionalId: worker.id,
        type: 'GENERAL',
        title: 'Shift invitation',
        message: parsed.data.message ? `${inviteMessage} Message: ${parsed.data.message}` : inviteMessage,
      });

      if (worker.user.email) {
        try {
          await sendEmail({
            to: worker.user.email,
            subject: `Shift invitation from ${shift.facility.name}`,
            html: `
              <h2>Shift invitation</h2>
              <p>${inviteMessage}</p>
              ${parsed.data.message ? `<p><strong>Message:</strong> ${parsed.data.message}</p>` : ''}
              <p>Please log in to Wezen Staffing to accept or decline this invitation.</p>
              <p>
                <a href="https://wezenstaffing.com/worker/shifts?invitationId=${invitation.id}" style="display:inline-block;padding:12px 18px;background:#0891b2;color:white;text-decoration:none;border-radius:999px;font-weight:bold;">Accept / Decline Invitation</a>
              </p>
            `,
            text: [
              'Shift invitation',
              inviteMessage,
              parsed.data.message ? `Message: ${parsed.data.message}` : '',
              'Open this link to accept or decline: https://wezenstaffing.com/worker/shifts?invitationId=' + invitation.id,
            ].filter(Boolean).join('\n'),
          });
        } catch (emailError) {
          console.error('Shift invitation email failed:', emailError);
        }
      }
    }

    res.status(201).json({ data: created });
  } catch (error) {
    console.error('POST /api/shifts/:id/invitations error:', error);
    res.status(500).json({ error: 'Failed to send shift invitations' });
  }
});

app.post('/api/shifts/:id/post-publicly', requireRole('FACILITY_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const shiftId = String(req.params.id || '');
    const userId = req.authUser!.userId;
    const facilityId = await getFacilityIdForUser(userId);

    if (!facilityId) {
      return res.status(404).json({ error: 'Facility admin not found' });
    }

    const shift = await prisma.shift.findUnique({
      where: { id: shiftId },
      select: { id: true, facilityId: true, status: true },
    });

    if (!shift) {
      return res.status(404).json({ error: 'Shift not found' });
    }

    if (shift.facilityId !== facilityId) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    if (shift.status !== 'INVITE_ONLY') {
      return res.status(400).json({ error: 'Only invite-only shifts can be posted publicly.' });
    }

    const updated = await prisma.shift.update({
      where: { id: shiftId },
      data: { status: 'OPEN' },
    });

    res.json({ data: updated });
  } catch (error) {
    console.error('POST /api/shifts/:id/post-publicly error:', error);
    res.status(500).json({ error: 'Failed to post shift publicly' });
  }
});

app.get('/api/worker/shift-invitations', requireRole('PROFESSIONAL'), async (req: AuthedRequest, res) => {
  try {
    const professionalId = await getProfessionalProfileIdForUser(req.authUser!.userId);

    if (!professionalId) {
      return res.status(404).json({ error: 'Professional profile not found' });
    }

    const invitations = await prisma.shiftInvitation.findMany({
      where: { professionalId },
      include: {
        shift: { include: { facility: true } },
      },
      orderBy: [{ createdAt: 'desc' }],
    });

    res.json({
      data: invitations.map((invite) => ({
        id: invite.id,
        status: invite.status,
        message: invite.message,
        createdAt: invite.createdAt,
        respondedAt: invite.respondedAt,
        shift: {
          id: invite.shift.id,
          role: invite.shift.role,
          shiftType: invite.shift.shiftType,
          date: invite.shift.date,
          time: `${invite.shift.startTimeLabel} - ${invite.shift.endTimeLabel}`,
          facilityName: invite.shift.facility.name,
          city: invite.shift.facility.city,
          state: invite.shift.facility.state,
          status: invite.shift.status,
        },
      })),
    });
  } catch (error) {
    console.error('GET /api/worker/shift-invitations error:', error);
    res.status(500).json({ error: 'Failed to fetch shift invitations' });
  }
});

app.post('/api/worker/shift-invitations/:id/respond', requireRole('PROFESSIONAL'), async (req: AuthedRequest, res) => {
  try {
    const invitationId = String(req.params.id || '');
    const action = String(req.body?.action || '').trim().toUpperCase();
    const professionalId = await getProfessionalProfileIdForUser(req.authUser!.userId);

    if (!professionalId) {
      return res.status(404).json({ error: 'Professional profile not found' });
    }

    if (!['ACCEPTED', 'DECLINED'].includes(action)) {
      return res.status(400).json({ error: 'action must be ACCEPTED or DECLINED' });
    }

    const invitation = await prisma.shiftInvitation.findUnique({
      where: { id: invitationId },
      include: {
        shift: true,
        professional: {
          include: {
            user: true,
          },
        },
      },
    });

    if (!invitation) {
      return res.status(404).json({ error: 'Invitation not found' });
    }

    if (invitation.professionalId !== professionalId) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const updated = await prisma.shiftInvitation.update({
      where: { id: invitationId },
      data: {
        status: action,
        respondedAt: new Date(),
      },
    });

    let request = null;

    if (action === 'ACCEPTED') {
      request = await prisma.shiftRequest.upsert({
        where: {
          shiftId_professionalId: {
            shiftId: invitation.shiftId,
            professionalId,
          },
        },
        update: {
          status: 'REQUESTED',
          reviewNotes: 'Worker accepted facility invitation.',
        },
        create: {
          shiftId: invitation.shiftId,
          professionalId,
          status: 'REQUESTED',
          reviewNotes: 'Worker accepted facility invitation.',
        },
      });
    }

    const workerName =
      [invitation.professional.user.firstName, invitation.professional.user.lastName]
        .filter(Boolean)
        .join(' ') || invitation.professional.user.email || 'Worker';

    const shiftDate = invitation.shift.date.toISOString().slice(0, 10);
    const shiftSummary = `${invitation.shift.role} ${invitation.shift.shiftType} on ${shiftDate} from ${invitation.shift.startTimeLabel} to ${invitation.shift.endTimeLabel}`;

    const relatedPath = `/facility/shift-detail/?shiftId=${invitation.shiftId}`;

    const title =
      action === 'ACCEPTED'
        ? 'Worker accepted shift invitation'
        : 'Worker declined shift invitation';

    const body =
      action === 'ACCEPTED'
        ? `${workerName} accepted your invitation for ${shiftSummary}. Please review and approve the request.`
        : `${workerName} declined your invitation for ${shiftSummary}.`;

    await createFacilityNotification({
      facilityId: invitation.facilityId,
      type: 'GENERAL',
      title,
      message: `${body}\nLink: ${relatedPath}`,
      pushData: {
        route:
          action === 'ACCEPTED'
            ? `/app/facility/shift-detail/index.html?shiftId=${invitation.shiftId}`
            : `/app/facility/shift-detail/index.html?shiftId=${invitation.shiftId}`,
        shiftId: invitation.shiftId,
      },
    });

    try {
      const recipients = await getFacilityNotificationRecipients(invitation.facilityId);
      if (recipients.length) {
        await sendEmail({
          to: recipients.join(','),
          subject: title,
          html: `<h2>${title}</h2><p>${body}</p><p><a href="https://wezenstaffing.com${relatedPath}" style="display:inline-block;padding:12px 18px;background:#0891b2;color:white;text-decoration:none;border-radius:999px;font-weight:bold;">Open Related Shift</a></p>`,
          text: `${title}\n${body}\nOpen related shift: https://wezenstaffing.com${relatedPath}`,
        });
      }
    } catch (emailError) {
      console.error('Facility shift invitation response email failed:', emailError);
    }

    res.json({ data: updated, request });
  } catch (error) {
    console.error('POST /api/worker/shift-invitations/:id/respond error:', error);
    res.status(500).json({ error: 'Failed to respond to shift invitation' });
  }
});

app.post('/api/shift-requests', requireRole('PROFESSIONAL'), async (req: AuthedRequest, res) => {
  const parsed = requestShiftSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  try {
    const userId = req.authUser!.userId;
    const professionalId = await getProfessionalProfileIdForUser(userId);

    if (!professionalId) {
      return res.status(404).json({ error: 'Professional profile not found' });
    }

    

    const shift = await prisma.shift.findUnique({
  where: { id: parsed.data.shiftId },
  select: {
    id: true,
    facilityId: true,
    date: true,
    shiftType: true,
    startTimeLabel: true,
    endTimeLabel: true,
    workersNeeded: true,
    status: true,
  },
});

    if (!shift) {
      return res.status(404).json({ error: 'Shift not found' });
    }

    const shiftStart = buildShiftStartDate(shift.date, shift.startTimeLabel);

if (shiftStart.getTime() <= Date.now()) {
  await prisma.shift.update({
    where: { id: shift.id },
    data: { status: 'UNFILLED' },
  });

  return res.status(400).json({
    error: 'This shift has already started and can no longer be requested.',
  });
}

if (shift.status !== 'OPEN') {
  return res.status(400).json({
    error: 'This shift is no longer open for requests.',
  });
}

        const facilityStatus = await ensureFacilityIsActive(shift.facilityId);
    if (!facilityStatus.ok) {
      return res.status(403).json({
        error: 'This facility is inactive and is no longer accepting shift requests',
      });
    }

    const dnr = await prisma.facilityDnr.findUnique({
      where: {
        facilityId_professionalId: {
          facilityId: shift.facilityId,
          professionalId,
        },
      },
    });

    if (dnr) {
      await createWorkerNotification({
        professionalId,
        type: 'DNR_BLOCK',
        title: 'Request blocked by facility',
        message: 'You cannot request shifts for this facility because you are on its Do Not Return list.',
      });

      return res.status(400).json({
        error: 'Worker is blocked from this facility',
        reasons: ['This facility has marked the worker as Do Not Return'],
      });
    }

    const existingRequestForShift = await prisma.shiftRequest.findFirst({
      where: {
        shiftId: shift.id,
        professionalId,
      },
      select: {
        id: true,
        status: true,
      },
    });

    if (existingRequestForShift) {
      return res.status(409).json({
        error: 'You already requested this shift before. You cannot request the same shift again, even if it is reopened.',
        existingRequestId: existingRequestForShift.id,
        existingStatus: existingRequestForShift.status,
      });
    }

    const eligibility = await getWorkerEligibility(professionalId);

    if (!eligibility.eligible) {
      return res.status(400).json({
        error: 'Worker is not eligible to request shifts',
        reasons: eligibility.reasons,
      });
    }

    const created = await prisma.shiftRequest.create({
      data: {
        shiftId: parsed.data.shiftId,
        professionalId,
      },
    });
    
    try {
  await sendFacilityShiftRequestEmail(created.id);
} catch (emailError) {
  console.error('Facility shift request email failed:', emailError);
}

    await createFacilityNotification({
      facilityId: shift.facilityId,
      type: 'GENERAL',
      title: 'New shift request',
      message: 'A worker requested one of your open shifts. Please review the applicant.',
    });

    res.status(201).json({ data: created });
  } catch (error) {
    console.error('POST /api/shift-requests error:', error);
    res.status(500).json({ error: 'Failed to create shift request' });
  }
});

app.get('/api/facility/requests', requireRole('FACILITY_ADMIN', 'FACILITY_STAFF'), async (req: AuthedRequest, res) => {
  try {
	
	const userId = req.authUser!.userId;
const facilityId = await getFacilityIdForUser(userId);

if (!facilityId) {
  return res.status(403).json({ error: 'Facility account not found' });
}

const facilityStatus = await ensureFacilityIsActive(facilityId);
if (!facilityStatus.ok) {
  clearAuthCookie(res);
  return res.status(403).json({ error: facilityStatus.error });
}

    const requests = await prisma.shiftRequest.findMany({
      where: {
        shift: {
          facilityId,
        },
      },
      include: {
        shift: {
          include: {
            facility: true,
          },
        },
        professional: {
          include: {
            user: true,
          },
        },
      },
      orderBy: [{ requestedAt: 'desc' }],
    });

    res.json({
      data: requests.map((request) => ({
        id: request.id,
        status: request.status,
        requestedAt: request.requestedAt,
        reviewedAt: request.reviewedAt,
        reviewNotes: request.reviewNotes,
        shift: {
          id: request.shift.id,
          role: request.shift.role,
          shiftType: request.shift.shiftType,
          date: request.shift.date,
          time: `${request.shift.startTimeLabel} - ${request.shift.endTimeLabel}`,
	  startTimeLabel: request.shift.startTimeLabel,
	  endTimeLabel: request.shift.endTimeLabel,
          facilityName: request.shift.facility.name,
          city: request.shift.facility.city,
	  state: request.shift.facility.state, 
          address:
    [
      request.shift.facility.addressLine1,
      request.shift.facility.addressLine2,
      request.shift.facility.city,
      request.shift.facility.state,
      request.shift.facility.zipCode,
    ]
      .filter(Boolean)
      .join(', '),
  	specialInstructions: request.shift.specialInstructions ?? null,
 },
        professional: {
          id: request.professional.id,
          firstName: request.professional.user.firstName,
          lastName: request.professional.user.lastName,
          email: request.professional.user.email,
          role: request.professional.role,
          city: request.professional.city,
          state: request.professional.state,
        },
      })),
    });
  } catch (error) {
    console.error('GET /api/facility/requests error:', error);
    res.status(500).json({ error: 'Failed to fetch facility requests' });
  }
});




app.post('/api/facility/invitations/:invitationId/dismiss', requireRole('FACILITY_ADMIN', 'FACILITY_STAFF'), async (req: AuthedRequest, res) => {
  try {
    const userId = req.authUser!.userId;
    const facilityId = await getFacilityIdForUser(userId);

    if (!facilityId) {
      return res.status(403).json({ error: 'Facility account not found' });
    }

    const invitationId = String(req.params.invitationId || '');

    const invitation = await prisma.shiftInvitation.findUnique({
      where: { id: invitationId },
    });

    if (!invitation || invitation.facilityId !== facilityId) {
      return res.status(404).json({ error: 'Invitation not found' });
    }

    if (invitation.status !== 'DECLINED') {
      return res.status(400).json({ error: 'Only declined invitations can be dismissed' });
    }

    const updated = await prisma.shiftInvitation.update({
      where: { id: invitationId },
      data: { status: 'DISMISSED' },
    });

    res.json({ data: updated });
  } catch (error) {
    console.error('POST /api/facility/invitations/:invitationId/dismiss error:', error);
    res.status(500).json({ error: 'Failed to dismiss invitation' });
  }
});

app.get('/api/facility/review-items', requireRole('FACILITY_ADMIN', 'FACILITY_STAFF'), async (req: AuthedRequest, res) => {
  try {
    const userId = req.authUser!.userId;
    const facilityId = await getFacilityIdForUser(userId);

    if (!facilityId) {
      return res.status(403).json({ error: 'Facility account not found' });
    }

    const facilityStatus = await ensureFacilityIsActive(facilityId);
    if (!facilityStatus.ok) {
      clearAuthCookie(res);
      return res.status(403).json({ error: facilityStatus.error });
    }

    const requests = await prisma.shiftRequest.findMany({
      where: {
        status: { in: ['REQUESTED', 'UNDER_REVIEW', 'CANCELLATION_REQUESTED'] },
        shift: { facilityId },
      },
      include: {
        shift: { include: { facility: true } },
        professional: { include: { user: true } },
      },
      orderBy: [{ requestedAt: 'desc' }],
    });

    const declinedInvites = await prisma.shiftInvitation.findMany({
      where: {
        facilityId,
        status: 'DECLINED',
      },
      include: {
        shift: { include: { facility: true } },
        professional: { include: { user: true } },
      },
      orderBy: [{ respondedAt: 'desc' }],
    });

    const requestItems = requests.map((request) => ({
      id: request.id,
      type: 'REQUEST',
      label:
        request.status === 'CANCELLATION_REQUESTED'
          ? 'Cancellation Requested'
          : request.reviewNotes === 'Worker accepted facility invitation.'
            ? 'Accepted Invite / Requested'
            : 'Requested',
      status: request.status,
      route: `/app/facility/applicant-detail/index.html?requestId=${request.id}`,
      createdAt: request.requestedAt,
      workerName:
        [request.professional.user.firstName, request.professional.user.lastName].filter(Boolean).join(' ') ||
        request.professional.user.email,
      workerEmail: request.professional.user.email,
      workerRole: request.professional.role,
      shift: {
        id: request.shift.id,
        role: request.shift.role,
        shiftType: request.shift.shiftType,
        date: request.shift.date,
        time: `${request.shift.startTimeLabel} - ${request.shift.endTimeLabel}`,
        facilityName: request.shift.facility.name,
      },
    }));

    const declinedItems = declinedInvites.map((invite) => ({
      id: invite.id,
      type: 'DECLINED_INVITATION',
      label: 'Rejected Invitation',
      status: 'DECLINED',
      route: `/app/facility/shift-detail/index.html?shiftId=${invite.shift.id}`,
      createdAt: invite.respondedAt || invite.createdAt,
      workerName:
        [invite.professional.user.firstName, invite.professional.user.lastName].filter(Boolean).join(' ') ||
        invite.professional.user.email,
      workerEmail: invite.professional.user.email,
      workerRole: invite.professional.role,
      shift: {
        id: invite.shift.id,
        role: invite.shift.role,
        shiftType: invite.shift.shiftType,
        date: invite.shift.date,
        time: `${invite.shift.startTimeLabel} - ${invite.shift.endTimeLabel}`,
        facilityName: invite.shift.facility.name,
      },
    }));

    const data = [...requestItems, ...declinedItems].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );

    res.json({ data });
  } catch (error) {
    console.error('GET /api/facility/review-items error:', error);
    res.status(500).json({ error: 'Failed to fetch facility review items' });
  }
});


app.put('/api/shift-requests/:id/notes', requireRole('FACILITY_ADMIN', 'FACILITY_STAFF'), async (req: AuthedRequest, res) => {
  try {
    const id = String(req.params.id || '');
    const userId = req.authUser!.userId;
    const facilityId = await getFacilityIdForUser(userId);
    const notes = String(req.body?.notes || '').trim();

    if (!id) {
      return res.status(400).json({ error: 'Request id is required' });
    }

    if (!facilityId) {
      return res.status(404).json({ error: 'Facility admin not found' });
    }

    const requestRecord = await prisma.shiftRequest.findUnique({
      where: { id },
      include: {
        shift: {
          select: {
            facilityId: true,
          },
        },
      },
    });

    if (!requestRecord) {
      return res.status(404).json({ error: 'Shift request not found' });
    }

    if (requestRecord.shift.facilityId !== facilityId) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const updated = await prisma.shiftRequest.update({
      where: { id },
      data: {
        reviewNotes: notes || null,
      },
    });

    res.json({ data: updated });
  } catch (error) {
    console.error('PUT /api/shift-requests/:id/notes error:', error);
    res.status(500).json({ error: 'Failed to update facility notes' });
  }
});

app.post('/api/shift-requests/:id/approve', requireRole('FACILITY_ADMIN', 'FACILITY_STAFF'), async (req: AuthedRequest, res) => {
  try {
    const id = String(req.params.id || '');
    const userId = req.authUser!.userId;
    const facilityId = await getFacilityIdForUser(userId);

    if (!id) {
      return res.status(400).json({ error: 'Request id is required' });
    }

    if (!facilityId) {
      return res.status(404).json({ error: 'Facility admin not found' });
    }

    const facilityStatus = await ensureFacilityIsActive(facilityId);
    if (!facilityStatus.ok) {
      clearAuthCookie(res);
      return res.status(403).json({ error: facilityStatus.error });
    }

    const updated = await prisma.$transaction(async (tx) => {
      const requestRecord = await tx.shiftRequest.findUnique({
        where: { id },
        include: {
          shift: {
            select: {
              id: true,
              facilityId: true,
              workersNeeded: true,
              status: true,
            },
          },
        },
      });

      if (!requestRecord) {
        throw new Error('SHIFT_REQUEST_NOT_FOUND');
      }

      if (requestRecord.shift.facilityId !== facilityId) {
        throw new Error('FORBIDDEN');
      }

      if (requestRecord.status === 'APPROVED') {
        return requestRecord;
      }

      if (!['OPEN', 'INVITE_ONLY'].includes(String(requestRecord.shift.status))) {
        throw new Error('SHIFT_NOT_OPEN');
      }

      await tx.$queryRaw`SELECT id FROM "Shift" WHERE id = ${requestRecord.shift.id} FOR UPDATE`;

      const approvedCount = await tx.shiftRequest.count({
        where: {
          shiftId: requestRecord.shift.id,
          status: 'APPROVED',
        },
      });

      if (approvedCount >= requestRecord.shift.workersNeeded) {
        throw new Error('SHIFT_FULL');
      }

      const approved = await tx.shiftRequest.update({
        where: { id },
        data: {
          status: 'APPROVED',
          reviewedAt: new Date(),
        },
      });

      const newApprovedCount = approvedCount + 1;

      if (newApprovedCount >= requestRecord.shift.workersNeeded) {
        await tx.shift.update({
          where: { id: requestRecord.shift.id },
          data: {
            status: 'FILLED',
          },
        });
      }

      return approved;
    });

    try {
      await sendWorkerShiftApprovedEmail(updated.id);
    } catch (emailError) {
      console.error('Worker approved shift email failed:', emailError);
    }

    await createWorkerNotification({
      professionalId: updated.professionalId,
      type: 'SHIFT_APPROVED',
      title: 'Shift approved',
      message: 'Your shift request has been approved by the facility.',
    });

    res.json({ data: updated });
  } catch (error) {
    const message = error instanceof Error ? error.message : '';

    if (message === 'SHIFT_REQUEST_NOT_FOUND') {
      return res.status(404).json({ error: 'Shift request not found' });
    }

    if (message === 'FORBIDDEN') {
      return res.status(403).json({ error: 'Forbidden' });
    }

    if (message === 'SHIFT_NOT_OPEN') {
      return res.status(400).json({ error: 'This shift is not open for approvals' });
    }

    if (message === 'SHIFT_FULL') {
      return res.status(400).json({ error: 'This shift is already fully assigned' });
    }

    console.error('POST /api/shift-requests/:id/approve error:', error);
    res.status(500).json({ error: 'Failed to approve request' });
  }
});

app.post('/api/shift-requests/:id/reject', requireRole('FACILITY_ADMIN', 'FACILITY_STAFF'), async (req: AuthedRequest, res) => {
  try {
    const id = String(req.params.id || '');
    const userId = req.authUser!.userId;
    const facilityId = await getFacilityIdForUser(userId);
    const rejectionReason = String(req.body?.reason || '').trim();

    if (!rejectionReason) {
      return res.status(400).json({ error: 'Rejection reason is required.' });
    }

    if (!facilityId) {
      return res.status(404).json({ error: 'Facility admin not found' });
    }

    const facilityStatus = await ensureFacilityIsActive(facilityId);
    if (!facilityStatus.ok) {
      clearAuthCookie(res);
      return res.status(403).json({ error: facilityStatus.error });
    }

    const requestRecord = await prisma.shiftRequest.findUnique({
      where: { id },
      include: {
        shift: {
          select: {
            id: true,
            facilityId: true,
          },
        },
      },
    });

    if (!requestRecord) {
      return res.status(404).json({ error: 'Shift request not found' });
    }

    if (requestRecord.shift.facilityId !== facilityId) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const updated = await prisma.shiftRequest.update({
      where: { id },
      data: {
        status: 'REJECTED',
        reviewedAt: new Date(),
        reviewNotes: rejectionReason,
      },
    });

    await createWorkerNotification({
      professionalId: updated.professionalId,
      type: 'SHIFT_REJECTED',
      title: 'Shift rejected',
      message: `Your shift request was rejected by the facility. Reason: ${rejectionReason}`,
    });

    res.json({ data: updated });
  } catch (error) {
    console.error('POST /api/shift-requests/:id/reject error:', error);
    res.status(500).json({ error: 'Failed to reject request' });
  }
});


app.post('/api/shift-requests/:id/no-show', requireRole('FACILITY_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const id = String(req.params.id || '');
    const userId = req.authUser!.userId;
    const facilityId = await getFacilityIdForUser(userId);

    if (!id) {
      return res.status(400).json({ error: 'Request id is required' });
    }

    if (!facilityId) {
      return res.status(404).json({ error: 'Facility admin not found' });
    }

    const existing = await prisma.shiftRequest.findUnique({
      where: { id },
      include: {
        shift: true,
        professional: {
          include: {
            user: true,
          },
        },
      },
    });

    if (!existing) {
      return res.status(404).json({ error: 'Shift request not found' });
    }

    if (existing.shift.facilityId !== facilityId) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    if (existing.status !== 'APPROVED') {
      return res.status(400).json({ error: 'Only approved workers can be marked as no-show.' });
    }

    const updated = await prisma.shiftRequest.update({
      where: { id },
      data: {
        status: 'NO_SHOW',
        reviewedAt: new Date(),
        reviewNotes: 'Marked no-show by facility',
      },
    });

    await createWorkerNotification({
      professionalId: updated.professionalId,
      type: 'GENERAL',
      title: 'Shift marked no-show',
      message: 'A facility marked you as no-show for an approved shift. Please contact Wezen Staffing if this is incorrect.',
    });

    res.json({ data: updated });
  } catch (error) {
    console.error('POST /api/shift-requests/:id/no-show error:', error);
    res.status(500).json({ error: 'Failed to mark no-show' });
  }
});

app.post('/api/shift-requests/:id/request-cancellation', requireRole('PROFESSIONAL'), async (req: AuthedRequest, res) => {
  try {
    const id = String(req.params.id || '');
    const userId = req.authUser!.userId;
    const professionalId = await getProfessionalProfileIdForUser(userId);
    const cancellationReason = String(req.body?.reason || '').trim();

    if (!cancellationReason) {
      return res.status(400).json({ error: 'Cancellation reason is required.' });
    }

    if (!id) {
      return res.status(400).json({ error: 'Request id is required' });
    }

    if (!professionalId) {
      return res.status(404).json({ error: 'Professional profile not found' });
    }

    const existing = await prisma.shiftRequest.findUnique({
      where: { id },
      include: {
        shift: {
          include: {
            facility: true,
          },
        },
        professional: {
          include: {
            user: true,
          },
        },
      },
    });

    if (!existing) {
      return res.status(404).json({ error: 'Shift request not found' });
    }

    if (existing.professionalId !== professionalId) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    if (existing.status !== 'APPROVED') {
      return res.status(400).json({ error: 'Only approved shifts can have a cancellation request.' });
    }

    const shiftStart = buildShiftStartDate(existing.shift.date, existing.shift.startTimeLabel);
const now = new Date();
const fourHoursMs = 4 * 60 * 60 * 1000;

if (shiftStart.getTime() - now.getTime() < fourHoursMs) {
  return res.status(400).json({
    error: 'Cancellation requests are not allowed within 4 hours of shift start time. Please contact Wezen Staffing support.',
  });
}

if (String(existing.reviewNotes || '').includes('Cancellation denied by facility')) {
  return res.status(400).json({
    error: 'You have already submitted a cancellation request for this shift. Please contact Wezen Staffing support if you need further help.',
  });
}

    const updated = await prisma.shiftRequest.update({
      where: { id },
      data: {
        status: 'CANCELLATION_REQUESTED',
        reviewedAt: null,
        reviewNotes: cancellationReason,
      },
    });

    await createWorkerNotification({
      professionalId,
      type: 'GENERAL',
      title: 'Cancellation request submitted',
      message: 'Your cancellation request has been sent to the facility for review.',
    });

    const workerName =
      `${existing.professional.user.firstName || ''} ${existing.professional.user.lastName || ''}`.trim() ||
      existing.professional.user.email ||
      'A worker';

    const shiftDateLabel = new Date(existing.shift.date).toLocaleDateString('en-US');

    await createFacilityNotification({
      facilityId: existing.shift.facilityId,
      type: 'GENERAL',
      title: 'Cancellation requested',
      message: `${workerName} requested cancellation for ${existing.shift.role} ${existing.shift.shiftType} on ${shiftDateLabel} from ${existing.shift.startTimeLabel} to ${existing.shift.endTimeLabel}. Reason: ${cancellationReason}`,
    });

    try {
      await sendFacilityShiftCancellationRequestEmail(updated.id);
    } catch (emailError) {
      console.error('Facility cancellation request email failed:', emailError);
    }

    res.json({ data: updated });
  } catch (error) {
    console.error('POST /api/shift-requests/:id/request-cancellation error:', error);
    res.status(500).json({ error: 'Failed to request cancellation' });
  }
});

app.post('/api/shift-requests/:id/approve-cancellation', requireRole('FACILITY_ADMIN', 'FACILITY_STAFF'), async (req: AuthedRequest, res) => {
  try {
    const id = String(req.params.id || '');
    const userId = req.authUser!.userId;
    const facilityId = await getFacilityIdForUser(userId);

    if (!facilityId) {
      return res.status(404).json({ error: 'Facility admin not found' });
    }

    const facilityStatus = await ensureFacilityIsActive(facilityId);
    if (!facilityStatus.ok) {
      clearAuthCookie(res);
      return res.status(403).json({ error: facilityStatus.error });
    }

    const existing = await prisma.shiftRequest.findUnique({
      where: { id },
      include: {
        shift: {
          include: {
            facility: true,
          },
        },
        professional: {
          include: {
            user: true,
          },
        },
      },
    });

    if (!existing) {
      return res.status(404).json({ error: 'Shift request not found' });
    }

    if (existing.shift.facilityId !== facilityId) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    if (existing.status !== 'CANCELLATION_REQUESTED') {
      return res.status(400).json({ error: 'This request is not awaiting cancellation approval.' });
    }

    const updated = await prisma.shiftRequest.update({
      where: { id },
      data: {
        status: 'CANCELLED',
        reviewedAt: new Date(),
        reviewNotes: 'Cancellation approved by facility. Worker released from this shift.',
      },
    });

    const remainingApprovedCount = await prisma.shiftRequest.count({
  where: {
    shiftId: existing.shiftId,
    status: 'APPROVED',
  },
});

if (
  existing.shift.status === 'FILLED' &&
  remainingApprovedCount < existing.shift.workersNeeded
) {
  await prisma.shift.update({
    where: { id: existing.shiftId },
    data: { status: 'OPEN' },
  });
}

    await createWorkerNotification({
      professionalId: updated.professionalId,
      type: 'GENERAL',
      title: 'Cancellation approved',
      message: 'Your cancellation request was approved by the facility. You have been released from this shift.',
    });

    if (existing.professional.user.email) {
      try {
        await sendEmail({
          to: existing.professional.user.email,
          subject: `Cancellation approved: ${existing.shift.facility.name}`,
          html: `
            <h2>Cancellation approved</h2>
            <p>Your cancellation request has been approved. You have been released from this shift.</p>
            <p><strong>Facility:</strong> ${existing.shift.facility.name}</p>
            <p><strong>Role:</strong> ${existing.shift.role}</p>
            <p><strong>Shift Type:</strong> ${existing.shift.shiftType}</p>
            <p><strong>Date:</strong> ${new Date(existing.shift.date).toLocaleDateString()}</p>
            <p><strong>Time:</strong> ${existing.shift.startTimeLabel} - ${existing.shift.endTimeLabel}</p>
          `,
          text: [
            'Cancellation approved',
            `Facility: ${existing.shift.facility.name}`,
            `Role: ${existing.shift.role}`,
            `Shift Type: ${existing.shift.shiftType}`,
            `Date: ${new Date(existing.shift.date).toLocaleDateString()}`,
            `Time: ${existing.shift.startTimeLabel} - ${existing.shift.endTimeLabel}`,
          ].join('\n'),
        });
      } catch (emailError) {
        console.error('Worker cancellation approved email failed:', emailError);
      }
    }

    res.json({ data: updated });
  } catch (error) {
    console.error('POST /api/shift-requests/:id/approve-cancellation error:', error);
    res.status(500).json({ error: 'Failed to approve cancellation request' });
  }
});

app.post('/api/shift-requests/:id/deny-cancellation', requireRole('FACILITY_ADMIN', 'FACILITY_STAFF'), async (req: AuthedRequest, res) => {
  try {
    const id = String(req.params.id || '');
    const userId = req.authUser!.userId;
    const facilityId = await getFacilityIdForUser(userId);
    const denialReason = String(req.body?.reason || '').trim();

    if (!denialReason) {
      return res.status(400).json({ error: 'Cancellation denial reason is required.' });
    }

    if (!facilityId) {
      return res.status(404).json({ error: 'Facility admin not found' });
    }

    const facilityStatus = await ensureFacilityIsActive(facilityId);
    if (!facilityStatus.ok) {
      clearAuthCookie(res);
      return res.status(403).json({ error: facilityStatus.error });
    }

    const existing = await prisma.shiftRequest.findUnique({
      where: { id },
      include: {
        shift: {
          include: {
            facility: true,
          },
        },
        professional: {
          include: {
            user: true,
          },
        },
      },
    });

    if (!existing) {
      return res.status(404).json({ error: 'Shift request not found' });
    }

    if (existing.shift.facilityId !== facilityId) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    if (existing.status !== 'CANCELLATION_REQUESTED') {
      return res.status(400).json({ error: 'This request is not awaiting cancellation review.' });
    }

    const updated = await prisma.shiftRequest.update({
      where: { id },
      data: {
        status: 'APPROVED',
        reviewedAt: new Date(),
        reviewNotes: `Cancellation denied by facility: ${denialReason}`,
      },
    });

    await createWorkerNotification({
      professionalId: updated.professionalId,
      type: 'GENERAL',
      title: 'Cancellation denied',
      message: `Your cancellation request was denied. You are still scheduled for this shift. Reason: ${denialReason}`,
    });

    if (existing.professional.user.email) {
      try {
        await sendEmail({
          to: existing.professional.user.email,
          subject: `Cancellation denied: ${existing.shift.facility.name}`,
          html: `
            <h2>Cancellation denied</h2>
            <p>Your cancellation request was denied. You remain scheduled for this shift.</p>
            <p><strong>Facility:</strong> ${existing.shift.facility.name}</p>
            <p><strong>Role:</strong> ${existing.shift.role}</p>
            <p><strong>Shift Type:</strong> ${existing.shift.shiftType}</p>
            <p><strong>Date:</strong> ${new Date(existing.shift.date).toLocaleDateString()}</p>
            <p><strong>Time:</strong> ${existing.shift.startTimeLabel} - ${existing.shift.endTimeLabel}</p>
          `,
          text: [
            'Cancellation denied',
            'You remain scheduled for this shift.',
            `Facility: ${existing.shift.facility.name}`,
            `Role: ${existing.shift.role}`,
            `Shift Type: ${existing.shift.shiftType}`,
            `Date: ${new Date(existing.shift.date).toLocaleDateString()}`,
            `Time: ${existing.shift.startTimeLabel} - ${existing.shift.endTimeLabel}`,
          ].join('\n'),
        });
      } catch (emailError) {
        console.error('Worker cancellation denied email failed:', emailError);
      }
    }

    res.json({ data: updated });
  } catch (error) {
    console.error('POST /api/shift-requests/:id/deny-cancellation error:', error);
    res.status(500).json({ error: 'Failed to deny cancellation request' });
  }
});

app.get('/api/worker/requests', async (req, res) => {
  try {
    const professionalId = String(req.query.professionalId || '');
    
    if (!professionalId) {

      return res.status(400).json({ error: 'professionalId is required' });
    }

    const requests = await prisma.shiftRequest.findMany({
      where: { professionalId },
      include: {
        shift: {
          include: {
            facility: true,
          },
        },
      },
      orderBy: [{ requestedAt: 'desc' }],
    });

    const data = requests.map((request) => ({
      id: request.id,
      status: request.status,
      requestedAt: request.requestedAt,
      reviewedAt: request.reviewedAt,
      reviewNotes: request.reviewNotes,
     shift: {
  id: request.shift.id,
  role: request.shift.role,
  shiftType: request.shift.shiftType,
  date: request.shift.date,
  time: `${request.shift.startTimeLabel} - ${request.shift.endTimeLabel}`,
  startTimeLabel: request.shift.startTimeLabel,
  endTimeLabel: request.shift.endTimeLabel,
  facilityName: request.shift.facility.name,
  city: request.shift.facility.city,
  state: request.shift.facility.state,
  address: [
    request.shift.facility.addressLine1,
    request.shift.facility.addressLine2,
    request.shift.facility.city,
    request.shift.facility.state,
    request.shift.facility.zipCode,
  ]
    .filter(Boolean)
    .join(', '),
  specialInstructions: request.shift.specialInstructions ?? null,
},    
}));

    res.json({ data });
  } catch (error) {
    console.error('GET /api/worker/requests error:', error);
    res.status(500).json({ error: 'Failed to fetch worker requests' });
  }
});

app.get('/api/worker/profile', async (req, res) => {
  try {
    const professionalId = String(req.query.professionalId || '');

    if (!professionalId) {
      return res.status(400).json({ error: 'professionalId is required' });
    }

    const profile = await prisma.professionalProfile.findUnique({
      where: { id: professionalId },
      include: {
        user: true,
      },
    });

    if (!profile) {
      return res.status(404).json({ error: 'Professional profile not found' });
    }

    res.json({
      data: {
        id: profile.id,
        role: profile.role,
        addressLine1: profile.addressLine1,
        addressLine2: profile.addressLine2,
        city: profile.city,
        state: profile.state,
        zipCode: profile.zipCode,
        maxDistanceMiles: profile.maxDistanceMiles,
        openShiftAlertsEnabled: profile.openShiftAlertsEnabled,
        openShiftAlertRadiusMiles: profile.openShiftAlertRadiusMiles,
        hourlyRateCents: profile.hourlyRateCents,
	regularPayRateCents: profile.regularPayRateCents,
	overtimePayRateCents: profile.overtimePayRateCents,
	doublePayRateCents: profile.doublePayRateCents,
        bio: profile.bio,
        onboardingStatus: profile.onboardingStatus,
        approvedByWezen: profile.approvedByWezen,
        firstName: profile.user.firstName,
        lastName: profile.user.lastName,
        email: profile.user.email,
        phone: profile.user.phone,
      },
    });
  } catch (error) {
    console.error('GET /api/worker/profile error:', error);
    res.status(500).json({ error: 'Failed to fetch worker profile' });
  }
});

const updateWorkerProfileSchema = z.object({
  professionalId: z.string().min(1),
  firstName: z.string().min(1),
  lastName: z.string().min(1),
  phone: z.string().optional(),
  addressLine1: z.string().optional(),
  addressLine2: z.string().optional(),
  city: z.string().optional(),
  state: z.string().optional(),
  zipCode: z.string().optional(),
  maxDistanceMiles: z.number().int().positive().optional(),
  openShiftAlertsEnabled: z.boolean().optional(),
  openShiftAlertRadiusMiles: z.number().int().positive().optional(),
  hourlyRateCents: z.number().int().nonnegative().optional(),
  bio: z.string().optional(),
});

app.put('/api/worker/profile', async (req, res) => {
  const parsed = updateWorkerProfileSchema.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  try {
    const current = await prisma.professionalProfile.findUnique({
      where: { id: parsed.data.professionalId },
      select: { userId: true },
    });

    if (!current) {
      return res.status(404).json({ error: 'Professional profile not found' });
    }

    const updated = await prisma.professionalProfile.update({
      where: { id: parsed.data.professionalId },
      data: {
        addressLine1: parsed.data.addressLine1,
        addressLine2: parsed.data.addressLine2,
        city: parsed.data.city,
        state: parsed.data.state,
        zipCode: parsed.data.zipCode,
        maxDistanceMiles: parsed.data.maxDistanceMiles,
        openShiftAlertsEnabled: parsed.data.openShiftAlertsEnabled,
        openShiftAlertRadiusMiles: parsed.data.openShiftAlertRadiusMiles,
        hourlyRateCents: parsed.data.hourlyRateCents,
        bio: parsed.data.bio,
      },
      include: {
        user: true,
      },
    });

    await prisma.user.update({
      where: { id: current.userId },
      data: {
        firstName: parsed.data.firstName,
        lastName: parsed.data.lastName,
        phone: parsed.data.phone,
      },
    });

    res.json({
      data: {
        id: updated.id,
        role: updated.role,
        addressLine1: updated.addressLine1,
        addressLine2: updated.addressLine2,
        city: updated.city,
        state: updated.state,
        zipCode: updated.zipCode,
        maxDistanceMiles: updated.maxDistanceMiles,
        openShiftAlertsEnabled: updated.openShiftAlertsEnabled,
        openShiftAlertRadiusMiles: updated.openShiftAlertRadiusMiles,
        hourlyRateCents: updated.hourlyRateCents,
        bio: updated.bio,
        onboardingStatus: updated.onboardingStatus,
        approvedByWezen: updated.approvedByWezen,
      },
    });
  } catch (error) {
    console.error('PUT /api/worker/profile error:', error);
    res.status(500).json({ error: 'Failed to update worker profile' });
  }
});

app.get('/api/worker/ach-enrollment', requireRole('PROFESSIONAL'), async (req: AuthedRequest, res) => {
  try {
    const professionalId = await getProfessionalProfileIdForUser(req.authUser!.userId);
    if (!professionalId) return res.status(404).json({ error: 'Professional profile not found' });

    const enrollment = await prisma.achEnrollment.findUnique({ where: { professionalId } });
    return res.json({ data: enrollment ? {
      status: enrollment.status,
      requestedAt: enrollment.requestedAt,
      submittedAt: enrollment.submittedAt,
      verifiedAt: enrollment.verifiedAt,
      rejectionReason: enrollment.rejectionReason,
    } : { status: 'NOT_REQUESTED' } });
  } catch (error) {
    console.error('GET /api/worker/ach-enrollment error:', error);
    return res.status(500).json({ error: 'Failed to load ACH enrollment' });
  }
});

const achEnrollmentSchema = z.object({
  legalName: z.string().trim().min(2).max(120),
  bankName: z.string().trim().min(2).max(120),
  accountType: z.enum(['CHECKING', 'SAVINGS']),
  routingNumber: z.string().regex(/^\d{9}$/, 'Routing number must contain 9 digits.'),
  accountNumber: z.string().regex(/^\d{4,17}$/, 'Account number must contain 4 to 17 digits.'),
  confirmAccountNumber: z.string(),
  zelleContact: z.string().trim().max(254, 'Zelle contact must be 254 characters or fewer.').optional().default(''),
  signatureName: z.string().trim().min(2).max(120),
  authorizationText: z.string().min(1),
}).superRefine((value, context) => {
  if (value.accountNumber !== value.confirmAccountNumber) {
    context.addIssue({ code: 'custom', path: ['confirmAccountNumber'], message: 'Account numbers do not match.' });
  }
  if (value.signatureName.toLowerCase() !== value.legalName.toLowerCase()) {
    context.addIssue({ code: 'custom', path: ['signatureName'], message: 'Signature must match the legal name.' });
  }
  if (value.authorizationText !== ACH_AUTHORIZATION_TEXT) {
    context.addIssue({ code: 'custom', path: ['authorizationText'], message: 'The authorization text must be accepted exactly.' });
  }
});

app.post('/api/worker/ach-enrollment', requireRole('PROFESSIONAL'), achUpload.single('supportingDocument'), async (req: AuthedRequest, res) => {
  req.body.routingNumber = String(req.body.routingNumber || '').replace(/[\s-]/g, '');
  req.body.accountNumber = String(req.body.accountNumber || '').replace(/[\s-]/g, '');
  req.body.confirmAccountNumber = String(req.body.confirmAccountNumber || '').replace(/[\s-]/g, '');
  const parsed = achEnrollmentSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  const file = req.file;
  if (!file) return res.status(400).json({ error: 'Upload a voided check or a clear snapshot showing the account number and routing number.' });
  if (!['application/pdf', 'image/jpeg', 'image/png'].includes(file.mimetype)) {
    return res.status(400).json({ error: 'Supporting document must be a PDF, JPG, or PNG.' });
  }

  try {
    const professionalId = await getProfessionalProfileIdForUser(req.authUser!.userId);
    if (!professionalId) return res.status(404).json({ error: 'Professional profile not found' });
    const current = await prisma.achEnrollment.findUnique({ where: { professionalId } });
    if (!current || !['REQUESTED', 'REJECTED', 'UPDATE_REQUESTED'].includes(current.status)) {
      return res.status(409).json({ error: 'An ACH enrollment request is not currently available.' });
    }

    const professional = await prisma.professionalProfile.findUnique({ where: { id: professionalId }, include: { user: true } });
    if (!professional) return res.status(404).json({ error: 'Professional profile not found' });
    const submittedAt = new Date();
    const authorizationPdf = await createAchAuthorizationPdf({
      legalName: parsed.data.legalName,
      bankName: parsed.data.bankName,
      accountType: parsed.data.accountType,
      routingNumber: parsed.data.routingNumber,
      accountNumber: parsed.data.accountNumber,
      zelleContact: parsed.data.zelleContact,
      signatureName: parsed.data.signatureName,
      authorizationText: parsed.data.authorizationText,
      submittedAt,
    });
    const fileName = `Wezen-ACH-Authorization-${submittedAt.toISOString().slice(0, 10)}.pdf`;
    const uploaded = await uploadBufferToCandidateAchFolder({
      firstName: professional.user.firstName,
      lastName: professional.user.lastName,
      professionalId,
      fileName,
      buffer: authorizationPdf,
      mimeType: 'application/pdf',
    });

    const updated = await prisma.achEnrollment.update({
      where: { id: current.id },
      data: {
        status: 'SUBMITTED',
        submittedAt,
        rejectionReason: null,
      },
    });

    await prisma.professionalDocument.create({
      data: {
        professionalId,
        uploadedByUserId: req.authUser!.userId,
        category: 'ACH',
        name: uploaded.name,
        fileUrl: uploaded.webUrl,
        storageProvider: 'ONEDRIVE',
        oneDriveItemId: uploaded.itemId,
        oneDriveWebUrl: uploaded.webUrl,
        oneDrivePath: `${uploaded.folderPath}/${uploaded.name}`,
        oneDriveFolder: uploaded.folderPath,
        mimeType: 'application/pdf',
        status: 'PENDING',
      },
    });
    const supporting = await uploadBufferToCandidateAchFolder({
      firstName: professional.user.firstName,
      lastName: professional.user.lastName,
      professionalId,
      fileName: `Supporting-${file.originalname}`,
      buffer: file.buffer,
      mimeType: file.mimetype,
    });
    await prisma.professionalDocument.create({
      data: {
        professionalId,
        uploadedByUserId: req.authUser!.userId,
        category: 'ACH',
        name: supporting.name,
        fileUrl: supporting.webUrl,
        storageProvider: 'ONEDRIVE',
        oneDriveItemId: supporting.itemId,
        oneDriveWebUrl: supporting.webUrl,
        oneDrivePath: `${supporting.folderPath}/${supporting.name}`,
        oneDriveFolder: supporting.folderPath,
        mimeType: file.mimetype,
        status: 'PENDING',
      },
    });

    await createAchAuditEvent({ enrollmentId: updated.id, actorUserId: req.authUser!.userId, action: 'SUBMITTED', metadataJson: { documentStoredInOneDrive: true }, req });
    const admins = await prisma.user.findMany({ where: { role: UserRole.INTERNAL_ADMIN, isActive: true }, select: { id: true, email: true, notificationEmail: true, notifyWorkerReadyForReview: true } });
    await Promise.all(admins.map(async (admin) => {
      if (admin.notifyWorkerReadyForReview) await createAdminNotification({ userId: admin.id, type: NotificationType.ACH_ENROLLMENT_SUBMITTED, title: 'ACH enrollment submitted', message: 'A worker submitted an ACH enrollment for payroll review.' });
      await sendEmail({ to: admin.notificationEmail || admin.email, subject: 'Wezen Staffing – ACH and Zelle payment information submitted', html: '<p>A worker submitted ACH and Zelle payment information for payroll review. Sign in to the internal portal to review it.</p>', text: 'A worker submitted ACH and Zelle payment information for payroll review. Sign in to the internal portal to review it.' });
    }));
    return res.json({ data: { status: updated.status, submittedAt: updated.submittedAt } });
  } catch (error) {
    console.error('POST /api/worker/ach-enrollment error:', error instanceof Error ? error.message : 'unknown');
    return res.status(500).json({ error: 'ACH enrollment could not be securely stored.' });
  }
});


app.put('/api/worker/notification-settings', requireRole('PROFESSIONAL'), async (req: AuthedRequest, res) => {
  try {
    const userId = req.authUser!.userId;
    const professionalId = await getProfessionalProfileIdForUser(userId);

    if (!professionalId) {
      return res.status(404).json({ error: 'Professional profile not found' });
    }

    const enabled = Boolean(req.body?.openShiftAlertsEnabled);
    const radius = Number(req.body?.openShiftAlertRadiusMiles || 50);

    const updated = await prisma.professionalProfile.update({
      where: { id: professionalId },
      data: {
        openShiftAlertsEnabled: enabled,
        openShiftAlertRadiusMiles: Number.isFinite(radius) && radius > 0 ? radius : 50,
      },
      select: {
        id: true,
        openShiftAlertsEnabled: true,
        openShiftAlertRadiusMiles: true,
      },
    });

    res.json({ data: updated });
  } catch (error) {
    console.error('PUT /api/worker/notification-settings error:', error);
    res.status(500).json({ error: 'Failed to update notification settings' });
  }
});

app.get('/api/worker/documents', requireRole('PROFESSIONAL'), async (req: AuthedRequest, res) => {
  try {
    const professionalId = await getProfessionalProfileIdForUser(req.authUser!.userId);

    if (!professionalId) {
      return res.status(400).json({ error: 'professionalId is required' });
    }

    const documents = await prisma.professionalDocument.findMany({
      where: { professionalId },
      orderBy: [{ createdAt: 'desc' }],
    });

    res.json({
      data: documents.map((doc) => ({
        id: doc.id,
        name: doc.name,
        category: doc.category,
        status: doc.status,
        expiresAt: doc.expiresAt,
        notes: doc.notes,
        fileUrl: doc.fileUrl,
        createdAt: doc.createdAt,
      })),
    });
  } catch (error) {
    console.error('GET /api/worker/documents error:', error);
    res.status(500).json({ error: 'Failed to fetch worker documents' });
  }
});

app.get('/api/worker/agreements', requireRole('PROFESSIONAL'), async (req: AuthedRequest, res) => {
  try {
    const userId = req.authUser!.userId;
    const professionalId = await getProfessionalProfileIdForUser(userId);

    if (!professionalId) {
      return res.status(404).json({ error: 'Professional profile not found' });
    }

    let agreements = await prisma.professionalAgreement.findMany({
      where: { professionalId },
      orderBy: [{ createdAt: 'desc' }],
    });

    if (agreements.length === 0) {
      await prisma.professionalAgreement.create({
        data: {
          professionalId,
          agreementType: 'ICA',
          status: 'NOT_STARTED',
        },
      });

      agreements = await prisma.professionalAgreement.findMany({
        where: { professionalId },
        orderBy: [{ createdAt: 'desc' }],
      });
    }

    res.json({
      data: agreements.map((agreement) => ({
        id: agreement.id,
        agreementType: agreement.agreementType,
        status: agreement.status,
        signedAt: agreement.signedAt,
        signerName: agreement.signerName,
        signerEmail: agreement.signerEmail,
        sentAt: agreement.sentAt,
        roleSnapshot: agreement.roleSnapshot,
        templateVersion: agreement.templateVersion,
        regularPayRateCents: agreement.regularPayRateCents,
        overtimePayRateCents: agreement.overtimePayRateCents,
        doublePayRateCents: agreement.doublePayRateCents,
        documentHash: agreement.unsignedDocumentHash,
        consentText: agreement.status === 'SENT' ? ICA_CONSENT_TEXT : null,
        downloadAvailable: agreement.status === 'SIGNED' && Boolean(agreement.signedDocumentItemId),
        createdAt: agreement.createdAt,
      })),
    });
  } catch (error) {
    console.error('GET /api/worker/agreements error:', error);
    res.status(500).json({ error: 'Failed to fetch worker agreements' });
  }
});

app.get('/api/worker/agreements/:agreementId/preview', requireRole('PROFESSIONAL'), async (req: AuthedRequest, res) => {
  try {
    const professionalId = await getProfessionalProfileIdForUser(req.authUser!.userId);
    if (!professionalId) return res.status(404).json({ error: 'Professional profile not found' });
    const agreement = await prisma.professionalAgreement.findFirst({
      where: { id: String(req.params.agreementId), professionalId, status: 'SENT' },
    });
    if (!agreement?.sentAt || !agreement.roleSnapshot || !agreement.unsignedDocumentHash ||
        agreement.regularPayRateCents == null || agreement.overtimePayRateCents == null || agreement.doublePayRateCents == null) {
      return res.status(404).json({ error: 'An issued agreement is not available for review.' });
    }
    const version = String(req.query.version || '');
    if (version && version !== agreement.unsignedDocumentHash) {
      return res.status(409).json({ error: 'Your agreement has changed. Refresh its status and review the newly issued agreement.' });
    }
    const profile = await prisma.professionalProfile.findUnique({ where: { id: professionalId }, include: { user: true } });
    if (!profile) return res.status(404).json({ error: 'Professional profile not found' });
    const snapshot = {
      agreementId: agreement.id,
      role: agreement.roleSnapshot as 'CNA' | 'LVN' | 'RN',
      workerName: `${profile.user.firstName || ''} ${profile.user.lastName || ''}`.trim(),
      workerEmail: profile.user.email,
      address: [profile.addressLine1, profile.addressLine2, profile.city, profile.state, profile.zipCode].filter(Boolean).join(', '),
      regularPayRateCents: agreement.regularPayRateCents,
      overtimePayRateCents: agreement.overtimePayRateCents,
      doublePayRateCents: agreement.doublePayRateCents,
      sentAt: agreement.sentAt,
    };
    const pdf = await createUnsignedIca(snapshot);
    if (sha256(pdf) !== agreement.unsignedDocumentHash) {
      return res.status(409).json({ error: 'The issued ICA could not be verified. Please ask Wezen Staffing to reissue it.' });
    }
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="Wezen-issued-ICA.pdf"');
    res.setHeader('Cache-Control', 'private, no-store');
    return res.send(pdf);
  } catch (error) {
    console.error('GET /api/worker/agreements/:agreementId/preview error:', error);
    return res.status(500).json({ error: 'The agreement could not be opened. Please try again.' });
  }
});

app.get('/api/worker/agreements/:agreementId/download', requireRole('PROFESSIONAL'), async (req: AuthedRequest, res) => {
  try {
    const professionalId = await getProfessionalProfileIdForUser(req.authUser!.userId);
    const agreement = await prisma.professionalAgreement.findFirst({ where: { id: String(req.params.agreementId), professionalId: professionalId || '', status: 'SIGNED' } });
    if (!agreement?.signedDocumentItemId) return res.status(404).json({ error: 'Signed agreement is not available.' });
    const buffer = await downloadOneDriveFileBuffer(agreement.signedDocumentItemId);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${agreement.signedDocumentName || 'Wezen-signed-ICA.pdf'}"`);
    return res.send(buffer);
  } catch (error) {
    console.error('GET /api/worker/agreements/:agreementId/download error:', error);
    return res.status(500).json({ error: 'Failed to download signed agreement.' });
  }
});

const signAgreementSchema = z.object({
  agreementType: z.enum(['ICA']),
  signerName: z.string().trim().min(2).max(120),
  signerEmail: z.email(),
  signatureDataUrl: z.string().regex(/^data:image\/png;base64,[A-Za-z0-9+/=]+$/).max(1_500_000),
  agreementId: z.string().min(1).optional(),
  expectedDocumentHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  consentAccepted: z.literal(true),
});

app.post('/api/worker/agreements/sign', requireRole('PROFESSIONAL'), async (req: AuthedRequest, res) => {
  const parsed = signAgreementSchema.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  try {
    const userId = req.authUser!.userId;
    const professionalId = await getProfessionalProfileIdForUser(userId);

    if (!professionalId) {
      return res.status(404).json({ error: 'Professional profile not found' });
    }

    const profile = await prisma.professionalProfile.findUnique({
      where: { id: professionalId },
      include: { user: true, agreements: true },
    });
    if (!profile) return res.status(404).json({ error: 'Professional profile not found' });
    const agreement = profile.agreements.find((item) => item.agreementType === parsed.data.agreementType);
    if (!agreement || agreement.status !== 'SENT' || !agreement.sentAt || !agreement.roleSnapshot ||
        agreement.regularPayRateCents == null || agreement.overtimePayRateCents == null || agreement.doublePayRateCents == null ||
        !agreement.unsignedDocumentHash) {
      return res.status(409).json({ error: 'Your ICA is not ready for signature. Please contact Wezen Staffing.' });
    }
    if ((parsed.data.agreementId && parsed.data.agreementId !== agreement.id) ||
        (parsed.data.expectedDocumentHash && parsed.data.expectedDocumentHash !== agreement.unsignedDocumentHash)) {
      return res.status(409).json({ error: 'Your agreement has changed. Refresh its status and review the newly issued agreement before signing.' });
    }
    const signerName = parsed.data.signerName;
    const signerEmail = profile.user.email;
    if (signerEmail.toLowerCase() !== parsed.data.signerEmail.toLowerCase()) {
      return res.status(400).json({ error: 'The signer email must match your authenticated account.' });
    }
    const snapshot = {
      agreementId: agreement.id,
      role: agreement.roleSnapshot as 'CNA' | 'LVN' | 'RN',
      workerName: `${profile.user.firstName || ''} ${profile.user.lastName || ''}`.trim(),
      workerEmail: profile.user.email,
      address: [profile.addressLine1, profile.addressLine2, profile.city, profile.state, profile.zipCode].filter(Boolean).join(', '),
      regularPayRateCents: agreement.regularPayRateCents,
      overtimePayRateCents: agreement.overtimePayRateCents,
      doublePayRateCents: agreement.doublePayRateCents,
      sentAt: agreement.sentAt,
    };
    const unsignedPdf = await createUnsignedIca(snapshot);
    if (sha256(unsignedPdf) !== agreement.unsignedDocumentHash) {
      return res.status(409).json({ error: 'The issued ICA could not be verified. Please ask Wezen Staffing to reissue it.' });
    }
    const signedAt = new Date();
    const signerIp = req.ip || req.socket.remoteAddress || '';
    const signerUserAgent = String(req.get('user-agent') || '');
    const signedPdf = await createSignedIca({ unsignedPdf, snapshot, signerName, signerEmail, signatureDataUrl: parsed.data.signatureDataUrl, signedAt, ipAddress: signerIp, userAgent: signerUserAgent });
    const fileName = `Wezen-ICA-${snapshot.role}-${snapshot.workerName.replace(/[^a-z0-9]+/gi, '-')}-${signedAt.toISOString().slice(0, 10)}.pdf`;
    const stored = await uploadBufferToCandidateAgreementFolder({ firstName: profile.user.firstName, lastName: profile.user.lastName, professionalId, fileName, buffer: signedPdf, mimeType: 'application/pdf' });
    const updatedAgreement = await prisma.professionalAgreement.update({
      where: { id: agreement.id },
      data: { status: 'SIGNED', signedAt, signerName, signerEmail, consentText: ICA_CONSENT_TEXT, signatureMethod: 'DRAWN', signerIp, signerUserAgent,
        signedDocumentItemId: stored.itemId, signedDocumentWebUrl: stored.webUrl, signedDocumentName: stored.name, signedDocumentHash: sha256(signedPdf),
        auditTrailJson: { issuedAt: agreement.sentAt.toISOString(), signedAt: signedAt.toISOString(), signerIp, signerUserAgent, authenticatedUserId: userId } },
    });

    await prisma.professionalProfile.update({
      where: { id: professionalId },
      data: {
        onboardingStatus: 'AGREEMENT_SIGNED',
      },
    });
await prisma.workerNotification.updateMany({
  where: {
    professionalId,
    title: 'Agreement ready to sign',
    isRead: false,
  },
  data: {
    isRead: true,
  },
});
    // Check if worker is ready for admin review
const documents = await prisma.professionalDocument.findMany({
  where: { professionalId },
});

const hasDocuments = documents.length > 0;

    if (hasDocuments) {
  await prisma.professionalProfile.update({
    where: { id: professionalId },
    data: {
      onboardingStatus: 'READY_FOR_REVIEW',
    },
  });

  console.log(`Worker ${professionalId} is READY_FOR_REVIEW`);
}

    try {
      const professionalName = snapshot.workerName || signerEmail;
      const admins = await prisma.user.findMany({
        where: {
          role: 'INTERNAL_ADMIN',
          isActive: true,
          notifyAgreementSigned: true,
        },
        select: {
          id: true,
          email: true,
          notificationEmail: true,
        },
      });

      await Promise.all(
        admins.map((admin) =>
          createAdminNotification({
            userId: admin.id,
            type: 'GENERAL',
            title: 'ICA signed',
            message: `${professionalName} signed the Independent Contractor Agreement.`,
          })
        )
      );

      await Promise.all(
        admins.map((admin) =>
          sendEmail({
            to: admin.notificationEmail || admin.email,
            subject: `ICA signed: ${professionalName}`,
            html: `<p><strong>${professionalName}</strong> signed the Independent Contractor Agreement on ${signedAt.toLocaleString('en-US', { timeZone: 'America/Los_Angeles' })}.</p><p>The completed agreement is available in the worker's profile in the Wezen Staffing admin portal.</p>`,
            text: `${professionalName} signed the Independent Contractor Agreement. The completed agreement is available in the worker's profile in the Wezen Staffing admin portal.`,
          })
        )
      );
    } catch (notificationError) {
      console.error('ICA signed admin notification failed:', notificationError);
    }

    res.json({
      data: {
        id: updatedAgreement.id,
        agreementType: updatedAgreement.agreementType,
        status: updatedAgreement.status,
        signedAt: updatedAgreement.signedAt,
        signerName: updatedAgreement.signerName,
        signerEmail: updatedAgreement.signerEmail,
        downloadAvailable: true,
      },
    });
    sendEmailWithAttachment({ to: signerEmail, subject: 'Your signed Wezen Staffing ICA', html: '<p>Your Independent Contractor Agreement is complete. A copy is attached for your records.</p>', text: 'Your Independent Contractor Agreement is complete. A copy is attached.', attachment: { fileName: stored.name, contentType: 'application/pdf', buffer: signedPdf } }).catch((emailError) => console.error('Signed ICA email failed:', emailError));
  } catch (error) {
    console.error('POST /api/worker/agreements/sign error:', error);
    res.status(500).json({ error: 'Failed to sign agreement' });
  }
});


app.post('/api/worker/documents/upload', upload.single('file'), requireRole('PROFESSIONAL'), async (req: AuthedRequest, res) => {
  let uploadedItemId: string | null = null;
  let documentSaved = false;

  try {
    const userId = req.authUser!.userId;
    const bodyProfessionalId = String(req.body.professionalId || '');
    const category = normalizeDocumentCategory(req.body.category);
    const name = String(req.body.name || '');
    const expiresAtRaw = String(req.body.expiresAt || '').trim();

    const professionalId = await getProfessionalProfileIdForUser(userId);

    if (!professionalId) {
      return res.status(404).json({ error: 'Professional profile not found' });
    }

    if (bodyProfessionalId && bodyProfessionalId !== professionalId) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    if (!category) {
      return res.status(400).json({ error: 'category is required' });
    }

    if (!acceptedDocumentCategories.has(category)) {
      return res.status(400).json({ error: 'Unsupported document category' });
    }

    if (!req.file) {
      return res.status(400).json({ error: 'file is required' });
    }

    let expiresAt: Date | null = null;

    if (expiresAtRaw) {
      const parsedDate = new Date(`${expiresAtRaw}T12:00:00.000Z`);

      if (Number.isNaN(parsedDate.getTime())) {
        return res.status(400).json({ error: 'expiresAt must be a valid date' });
      }

      expiresAt = parsedDate;
    }

    const professional = await prisma.professionalProfile.findUnique({
      where: { id: professionalId },
      include: {
        user: true,
      },
    });

    if (!professional) {
      return res.status(404).json({ error: 'Professional profile not found' });
    }

    const originalExt = path.extname(req.file.originalname || '');
    const rawUploadedName = name || req.file.originalname;
    const uploadedName =
      originalExt && !path.extname(rawUploadedName)
        ? `${rawUploadedName}${originalExt}`
        : rawUploadedName;

    const uploaded = await uploadFileToCandidateFolder({
      firstName: professional.user.firstName,
      lastName: professional.user.lastName,
      professionalId,
      originalFileName: uploadedName,
      localFilePath: req.file.path,
      mimeType: req.file.mimetype,
    });
    uploadedItemId = uploaded.itemId;

    const document = await prisma.professionalDocument.create({
      data: {
        professionalId,
        uploadedByUserId: userId,
        category: category as any,
        name: uploadedName,
        fileUrl: uploaded.webUrl,
        storageProvider: 'ONEDRIVE',
        oneDriveItemId: uploaded.itemId,
        oneDriveWebUrl: uploaded.webUrl,
        oneDrivePath: `${uploaded.folderPath}/${uploaded.name}`,
        oneDriveFolder: uploaded.folderPath,
        mimeType: req.file.mimetype || null,
        status: 'PENDING',
        expiresAt,
      },
    });
    documentSaved = true;

    try {
      await fs.promises.unlink(req.file.path);
    } catch (cleanupError) {
      console.warn('Failed to remove temp upload file:', cleanupError);
    }

    const professionalName =
      `${professional.user.firstName || ''} ${professional.user.lastName || ''}`.trim() ||
      professional.user.email ||
      'Unknown Professional';

    const professionalEmail = professional.user.email || 'Not available';

    try {
      const admins = await prisma.user.findMany({
        where: {
          role: 'INTERNAL_ADMIN',
          isActive: true,
          notifyDocumentUploads: true,
        },
        select: { id: true },
      });

      await Promise.all(
        admins.map((admin) =>
          createAdminNotification({
            userId: admin.id,
            type: 'GENERAL',
            title: 'Document uploaded',
            message: `${professionalName} uploaded ${document.category} for review.`,
          })
        )
      );
    } catch (notificationError) {
      console.error('Document upload admin notification failed:', notificationError);
    }

    try {
  if (!ADMIN_ALERT_EMAIL) {
    console.error('Document upload email skipped: ADMIN_ALERT_EMAIL is not configured');
  } else {
    console.log('Sending document upload admin email', {
      to: ADMIN_ALERT_EMAIL,
      professionalId,
      documentId: document.id,
      category: document.category,
      storageProvider: document.storageProvider,
    });

    await sendEmail({
      to: ADMIN_ALERT_EMAIL,
      subject: `Document uploaded for review: ${document.category}`,
      html: `
        <h2>Candidate document uploaded</h2>
        <p><strong>Professional:</strong> ${professionalName}</p>
        <p><strong>Email:</strong> ${professionalEmail}</p>
        <p><strong>Document Name:</strong> ${document.name}</p>
        <p><strong>Category:</strong> ${document.category}</p>
        <p><strong>Status:</strong> ${document.status}</p>
        <p><strong>Uploaded At:</strong> ${document.createdAt.toISOString()}</p>
        <p><strong>Storage Provider:</strong> ${document.storageProvider}</p>
        <p><strong>OneDrive Folder:</strong> ${document.oneDriveFolder || 'Not available'}</p>
        <p><strong>OneDrive File:</strong> <a href="${document.oneDriveWebUrl || document.fileUrl}">${document.oneDriveWebUrl || document.fileUrl}</a></p>
        ${
          document.expiresAt
            ? `<p><strong>Expires At:</strong> ${document.expiresAt.toISOString()}</p>`
            : ''
        }
      `,
      text: [
        'Candidate document uploaded',
        `Professional: ${professionalName}`,
        `Email: ${professionalEmail}`,
        `Document Name: ${document.name}`,
        `Category: ${document.category}`,
        `Status: ${document.status}`,
        `Uploaded At: ${document.createdAt.toISOString()}`,
        `Storage Provider: ${document.storageProvider}`,
        `OneDrive Folder: ${document.oneDriveFolder || 'Not available'}`,
        `OneDrive File: ${document.oneDriveWebUrl || document.fileUrl}`,
        document.expiresAt ? `Expires At: ${document.expiresAt.toISOString()}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    });

    console.log('Document upload admin email sent', {
      to: ADMIN_ALERT_EMAIL,
      documentId: document.id,
    });
  }
} catch (emailError) {
  console.error('Document upload email notification failed:', emailError);
}


    try {
      const requiredCategories = ['LICENSE', 'CPR', 'PHYSICAL', 'TB_REPORT', 'ID'];

      const allDocs = await prisma.professionalDocument.findMany({
        where: { professionalId },
        select: {
          category: true,
          status: true,
        },
      });

      const uploadedRequiredCategories = new Set(
        allDocs
          .filter((doc) => requiredCategories.includes(String(doc.category)))
          .map((doc) => String(doc.category))
      );

      const hasAllRequiredDocsUploaded = requiredCategories.every((category) =>
        uploadedRequiredCategories.has(category)
      );

      if (hasAllRequiredDocsUploaded) {
        const admins = await prisma.user.findMany({
          where: {
            role: 'INTERNAL_ADMIN',
            isActive: true,
            notifyWorkerReadyForReview: true,
          },
          select: { id: true },
        });

        await Promise.all(
          admins.map((admin) =>
            createAdminNotification({
              userId: admin.id,
              type: 'GENERAL',
              title: 'Worker ready for review',
              message: `${professionalName} uploaded all required documents and is ready for admin review.`,
            })
          )
        );
      }

      if (hasAllRequiredDocsUploaded && ADMIN_ALERT_EMAIL) {
        await sendEmail({
          to: ADMIN_ALERT_EMAIL,
          subject: `Worker ready for document review: ${professionalName}`,
          html: `
            <h2>Worker uploaded all required documents</h2>
            <p><strong>Professional:</strong> ${professionalName}</p>
            <p><strong>Email:</strong> ${professionalEmail}</p>
            <p>The worker has uploaded all required documents and is ready for admin review.</p>
            <ul>
              <li>License</li>
              <li>CPR / BLS</li>
              <li>Physical Report</li>
              <li>TB Report</li>
                            <li>State ID</li>
            </ul>
          `,
          text: [
            'Worker uploaded all required documents',
            `Professional: ${professionalName}`,
            `Email: ${professionalEmail}`,
            'Required documents uploaded:',
            'License',
            'CPR / BLS',
            'Physical Report',
            'TB Report',
            'State ID',
          ].join('\n'),
        });
      }
    } catch (readyEmailError) {
      console.error('All required documents uploaded email failed:', readyEmailError);
    }

    return res.status(201).json({
      data: {
        id: document.id,
        name: document.name,
        category: document.category,
        status: document.status,
        expiresAt: document.expiresAt,
        fileUrl: document.fileUrl,
        storageProvider: document.storageProvider,
        oneDriveItemId: document.oneDriveItemId,
        oneDriveWebUrl: document.oneDriveWebUrl,
        oneDriveFolder: document.oneDriveFolder,
        createdAt: document.createdAt,
      },
    });
  } catch (error) {
    console.error('POST /api/worker/documents/upload error:', error);

    if (uploadedItemId && !documentSaved) {
      try {
        await deleteOneDriveDocumentItems([uploadedItemId]);
      } catch (cleanupError) {
        console.error('Failed to remove orphaned OneDrive upload:', cleanupError);
      }
    }

    if (req.file?.path) {
      try {
        await fs.promises.unlink(req.file.path);
      } catch (cleanupError: any) {
        if (cleanupError?.code !== 'ENOENT') {
          console.warn('Failed to remove temp upload file after error:', cleanupError);
        }
      }
    }

    return res.status(500).json({
      error: 'The document could not be saved. Please try again.',
    });
  }
});

app.post('/api/worker/change-password', requireRole('PROFESSIONAL'), async (req: AuthedRequest, res) => {
  const parsed = changePasswordSchema.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  try {
    const userId = req.authUser!.userId;

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        passwordHash: true,
        role: true,
      },
    });

    if (!user || user.role !== 'PROFESSIONAL') {
      return res.status(404).json({ error: 'Worker user not found' });
    }

    if (!user.passwordHash) {
      return res.status(400).json({ error: 'Password is not set for this account' });
    }

    const matches = await verifyPassword(parsed.data.currentPassword, user.passwordHash);

    if (!matches) {
      return res.status(400).json({ error: 'Current password is incorrect' });
    }

    const newPasswordHash = await hashPassword(parsed.data.newPassword);

    await prisma.user.update({
      where: { id: user.id },
      data: {
        passwordHash: newPasswordHash,
      },
    });

    res.json({ ok: true });
  } catch (error) {
    console.error('POST /api/worker/change-password error:', error);
    res.status(500).json({ error: 'Failed to change password' });
  }
});

app.get('/api/facility/applicants/:requestId', requireRole('FACILITY_ADMIN', 'FACILITY_STAFF'),  async (req, res) => {
  try {
    const requestId = String(req.params.requestId || '');

    if (!requestId) {
      return res.status(400).json({ error: 'requestId is required' });
    }

    const request = await prisma.shiftRequest.findUnique({
      where: { id: requestId },
      include: {
        shift: {
          include: {
            facility: true,
          },
        },
        professional: {
          include: {
            user: true,
            documents: true,
            facilityDnrs: true,
          },
        },
      },
    });

    if (!request) {
      return res.status(404).json({ error: 'Applicant request not found' });
    }

    res.json({
      data: {
        id: request.id,
        status: request.status,
        requestedAt: request.requestedAt,
        reviewedAt: request.reviewedAt,
        reviewNotes: request.reviewNotes,
        shift: {
          id: request.shift.id,
          role: request.shift.role,
          shiftType: request.shift.shiftType,
          date: request.shift.date,
          time: `${request.shift.startTimeLabel} - ${request.shift.endTimeLabel}`,
          facilityName: request.shift.facility.name,
          city: request.shift.facility.city,
          state: request.shift.facility.state,
        },
        professional: {
          id: request.professional.id,
          role: request.professional.role,
          city: request.professional.city,
          state: request.professional.state,
          firstName: request.professional.user.firstName,
          lastName: request.professional.user.lastName,
          email: request.professional.user.email,
          phone: request.professional.user.phone,
          isDnr:
	  request.professional.facilityDnrs.some(
	    (item) => item.facilityId === request.shift.facilityId
	  ),
    	dnrReason:
	  request.professional.facilityDnrs.find(
	    (item) => item.facilityId === request.shift.facilityId
	  )?.reason ?? null,
          documents: getFacilityShareableDocuments(request.professional.documents).map((doc) => ({
            id: doc.id,
            name: doc.name,
            category: doc.category,
            status: doc.status,
            expiresAt: doc.expiresAt,
            notes: doc.notes,
            fileUrl: doc.fileUrl,
            createdAt: doc.createdAt,
          })),
        },
      },
    });
  } catch (error) {
    console.error('GET /api/facility/applicants/:requestId error:', error);
    res.status(500).json({ error: 'Failed to fetch applicant detail' });
  }
});

app.get('/api/facility/applicants/:requestId/documents', requireRole('FACILITY_ADMIN', 'FACILITY_STAFF'), async (req: AuthedRequest, res) => {
  try {
    const requestId = String(req.params.requestId || '');
    const userId = req.authUser!.userId;
    const facilityId = await getFacilityIdForUser(userId);

    if (!requestId) {
      return res.status(400).json({ error: 'requestId is required' });
    }

    if (!facilityId) {
      return res.status(404).json({ error: 'Facility admin not found' });
    }

    const requestRecord = await prisma.shiftRequest.findUnique({
      where: { id: requestId },
      include: {
        shift: {
          select: {
            facilityId: true,
          },
        },
        professional: {
          include: {
            documents: {
              orderBy: [{ createdAt: 'desc' }],
            },
          },
        },
      },
    });

    if (!requestRecord) {
      return res.status(404).json({ error: 'Applicant request not found' });
    }

    if (requestRecord.shift.facilityId !== facilityId) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    res.json({
      data: getFacilityShareableDocuments(requestRecord.professional.documents).map((doc) => ({
        id: doc.id,
        name: doc.name,
        category: doc.category,
        status: doc.status,
        createdAt: doc.createdAt,
      })),
    });
  } catch (error) {
    console.error('GET /api/facility/applicants/:requestId/documents error:', error);
    res.status(500).json({ error: 'Failed to fetch applicant documents' });
  }
});

app.get('/api/worker/eligibility', requireRole('PROFESSIONAL'), async (req: AuthedRequest, res) => {
  try {
    const userId = req.authUser!.userId;
    const professionalId = await getProfessionalProfileIdForUser(userId);

    if (!professionalId) {
      return res.status(404).json({ error: 'Professional profile not found' });
    }

    const result = await getWorkerEligibility(professionalId);

    res.json({
      data: result,
    });
  } catch (error) {
    console.error('GET /api/worker/eligibility error:', error);
    res.status(500).json({ error: 'Failed to fetch worker eligibility' });
  }
});

app.get('/api/admin/workers', requireRole('INTERNAL_ADMIN'), async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    const role = String(req.query.role || '').trim();

    const workers = await prisma.professionalProfile.findMany({
      where: {
        ...(role && ['CNA', 'LVN', 'RN'].includes(role)
          ? { role: role as any }
          : {}),

        ...(q
          ? {
              user: {
                OR: [
                  {
                    firstName: {
                      contains: q,
                      mode: 'insensitive',
                    },
                  },
                  {
                    lastName: {
                      contains: q,
                      mode: 'insensitive',
                    },
                  },
                  {
                    email: {
                      contains: q,
                      mode: 'insensitive',
                    },
                  },
                ],
              },
            }
          : {}),
      },

      include: {
        user: true,
        documents: true,
        agreements: true,
      },

      orderBy: [{ updatedAt: 'desc' }],
    });

    res.json({
      data: workers.map((worker) => {
        const approvedDocs = worker.documents.filter((doc) => doc.status === 'APPROVED').length;
        const pendingDocs = worker.documents.filter((doc) => doc.status === 'PENDING').length;
        const rejectedDocs = worker.documents.filter((doc) => doc.status === 'REJECTED').length;
        const expiredDocs = worker.documents.filter((doc) => doc.status === 'EXPIRED').length;
        const ica = worker.agreements.find((agreement) => agreement.agreementType === 'ICA');

        return {
          id: worker.id,
          role: worker.role,
          firstName: worker.user.firstName,
          lastName: worker.user.lastName,
          email: worker.user.email,
          workerCode: worker.user.workerCode,
          city: worker.city,
          state: worker.state,
          regularPayRateCents: worker.regularPayRateCents,
	  overtimePayRateCents: worker.overtimePayRateCents,
 	  doublePayRateCents: worker.doublePayRateCents,
	  onboardingStatus: worker.onboardingStatus,
          approvedByWezen: worker.approvedByWezen,
          icaStatus: ica?.status || 'NOT_STARTED',
          counts: {
            approvedDocs,
            pendingDocs,
            rejectedDocs,
            expiredDocs,
            totalDocs: worker.documents.length,
          },
        };
      }),
    });
  } catch (error) {
    console.error('GET /api/admin/workers error:', error);
    res.status(500).json({ error: 'Failed to fetch admin workers list' });
  }
});

app.get('/api/admin/workers/:professionalId', requireRole('INTERNAL_ADMIN'), async (req, res) => {
  try {
    const professionalId = String(req.params.professionalId || '');

    if (!professionalId) {
      return res.status(400).json({ error: 'professionalId is required' });
    }

    const worker = await prisma.professionalProfile.findUnique({
      where: { id: professionalId },
      include: {
        user: true,
        documents: true,
        agreements: true,
        requests: {
          include: {
            shift: {
              include: {
                facility: true,
              },
            },
          },
          orderBy: [{ requestedAt: 'desc' }],
        },
      },
    });

    if (!worker) {
      return res.status(404).json({ error: 'Worker not found' });
    }
    
    if (worker.user.isSystemUser) {
  return res.status(403).json({
    error: 'System users cannot be deleted.',
  });
}

    const workerEligibility = await getWorkerEligibility(professionalId);
    const payrollDocumentReasons = workerEligibility.reasons.filter((reason) => reason.toLowerCase().includes('document'));

    res.json({
      data: {
        id: worker.id,
        role: worker.role,
        city: worker.city,
        state: worker.state,
        zipCode: worker.zipCode,
        maxDistanceMiles: worker.maxDistanceMiles,
        hourlyRateCents: worker.hourlyRateCents,
        regularPayRateCents: worker.regularPayRateCents,
        overtimePayRateCents: worker.overtimePayRateCents,
        doublePayRateCents: worker.doublePayRateCents,
        bio: worker.bio,
        onboardingStatus: worker.onboardingStatus,
        approvedByWezen: worker.approvedByWezen,
        isTestAccount: worker.isTestAccount,
        payrollActivationSentAt: worker.payrollActivationSentAt,
        payrollActivatedAt: worker.payrollActivatedAt,
        payrollActivationEligible: worker.approvedByWezen && Boolean(worker.user.workerCode) && payrollDocumentReasons.length === 0,
        payrollActivationReasons: payrollDocumentReasons,
        isSystemUser: worker.user.isSystemUser,
        firstName: worker.user.firstName,
        lastName: worker.user.lastName,
        email: worker.user.email,
        phone: worker.user.phone,
        documents: getAdminVisibleDocuments(worker.documents)
          .map((doc) => ({
          id: doc.id,
          name: doc.name,
          category: doc.category,
          status: doc.status,
          expiresAt: doc.expiresAt,
          notes: doc.notes,
          fileUrl: doc.fileUrl,
          createdAt: doc.createdAt,
          facilityShareable: getFacilityShareableDocuments(worker.documents).some((item) => item.id === doc.id),
        })),
        agreements: worker.agreements.map((agreement) => ({
          id: agreement.id,
          agreementType: agreement.agreementType,
          status: agreement.status,
          signedAt: agreement.signedAt,
          signerName: agreement.signerName,
          signerEmail: agreement.signerEmail,
        })),
        requests: worker.requests.map((request) => ({
          id: request.id,
          status: request.status,
          requestedAt: request.requestedAt,
          shift: {
            id: request.shift.id,
            role: request.shift.role,
            shiftType: request.shift.shiftType,
            date: request.shift.date,
            time: `${request.shift.startTimeLabel} - ${request.shift.endTimeLabel}`,
            facilityName: request.shift.facility.name,
          },
        })),
      },
    });
  } catch (error) {
    console.error('GET /api/admin/workers/:professionalId error:', error);
    res.status(500).json({ error: 'Failed to fetch admin worker detail' });
  }
});

const adminRejectDocumentSchema = z.object({
  notes: z.string().min(1),
});

const adminResetWorkerPasswordSchema = z.object({
  newPassword: z.string().min(8),
});

app.post('/api/admin/workers/:professionalId/ach/request', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const professionalId = String(req.params.professionalId || '');
    const worker = await prisma.professionalProfile.findUnique({ where: { id: professionalId }, include: { user: true } });
    if (!worker) return res.status(404).json({ error: 'Worker not found' });

    const now = new Date();
    const enrollment = await prisma.achEnrollment.upsert({
      where: { professionalId },
      create: { professionalId, status: 'REQUESTED', requestedAt: now },
      update: { status: 'REQUESTED', requestedAt: now, rejectionReason: null },
    });

    await createAchAuditEvent({ enrollmentId: enrollment.id, actorUserId: req.authUser!.userId, action: 'REQUESTED', metadataJson: {}, req });
    await createWorkerNotification({ professionalId, type: NotificationType.ACH_ENROLLMENT_REQUESTED, title: 'Payment information requested', message: 'Wezen Staffing asked you to securely complete your ACH and Zelle payment information in the worker portal.' });
    const webBaseUrl = process.env.FRONTEND_URL || 'https://wezenstaffing.com';
    await sendEmail({
      to: worker.user.email,
      subject: 'Wezen Staffing – ACH and Zelle Payment Information Request',
      html: `<div style="font-family:ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#0f172a;max-width:640px;margin:auto"><img src="${webBaseUrl}/logo.png" alt="Wezen Staffing" width="280" style="display:block;width:280px;height:auto"><h2 style="color:#0f172a">Set up your payment information</h2><p>Hello ${worker.user.firstName || ''},</p><p>Wezen Staffing has requested that you securely complete your ACH Direct Deposit Authorization and provide a Zelle mobile number or email address if you would like to receive payments through Zelle.</p><p><a href="${webBaseUrl}/worker/ach" style="display:inline-block;background:#0891b2;color:white;padding:12px 18px;border-radius:999px;text-decoration:none;font-weight:600">Complete Payment Enrollment</a></p><p>For your security, please do not send payment information or bank documents by email. Wezen Staffing does not initiate payments through this website; payroll staff use the company bank ACH portal or Zelle process.</p><p>Thank you,<br><strong>Wezen Staffing</strong></p></div>`,
      text: `Wezen Staffing has requested that you complete your ACH Direct Deposit Authorization and provide a Zelle mobile number or email address if you would like to receive payments through Zelle. Sign in securely at ${webBaseUrl}/worker/ach. Do not send payment information or bank documents by email. Wezen Staffing does not initiate payments through this website; payroll staff use the company bank ACH portal or Zelle process.`,
    });
    return res.json({ data: { status: enrollment.status, requestedAt: enrollment.requestedAt } });
  } catch (error) {
    console.error('POST /api/admin/workers/:professionalId/ach/request error:', error instanceof Error ? error.message : 'unknown');
    return res.status(500).json({ error: 'Failed to send ACH enrollment request' });
  }
});

app.get('/api/admin/workers/:professionalId/ach', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  if (!(await requireAchPayrollAdmin(req, res))) return;
  try {
    const enrollment = await prisma.achEnrollment.findUnique({ where: { professionalId: String(req.params.professionalId || '') } });
    return res.json({ data: enrollment ? {
      status: enrollment.status,
      requestedAt: enrollment.requestedAt,
      submittedAt: enrollment.submittedAt,
      verifiedAt: enrollment.verifiedAt,
      rejectionReason: enrollment.rejectionReason,
    } : { status: 'NOT_REQUESTED' } });
  } catch (error) {
    console.error('GET /api/admin/workers/:professionalId/ach error:', error);
    return res.status(500).json({ error: 'Failed to load ACH enrollment' });
  }
});

app.post('/api/admin/workers/:professionalId/ach/verify', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  if (!(await requireAchPayrollAdmin(req, res))) return;
  try {
    const professionalId = String(req.params.professionalId || '');
    const enrollment = await prisma.achEnrollment.findUnique({ where: { professionalId } });
    if (!enrollment || enrollment.status !== 'SUBMITTED') return res.status(409).json({ error: 'Only submitted ACH enrollments can be verified.' });
    const updated = await prisma.achEnrollment.update({ where: { id: enrollment.id }, data: { status: 'VERIFIED', verifiedAt: new Date(), verifiedByUserId: req.authUser!.userId } });
    await createAchAuditEvent({ enrollmentId: updated.id, actorUserId: req.authUser!.userId, action: 'VERIFIED', metadataJson: { documentReviewCompleted: true }, req });
    return res.json({ data: { status: updated.status, verifiedAt: updated.verifiedAt } });
  } catch (error) {
    console.error('POST /api/admin/workers/:professionalId/ach/verify error:', error);
    return res.status(500).json({ error: 'Failed to verify ACH enrollment' });
  }
});

app.post('/api/admin/workers/:professionalId/ach/reject', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  if (!(await requireAchPayrollAdmin(req, res))) return;
  const reason = z.string().trim().min(3).max(500).safeParse(req.body?.reason);
  if (!reason.success) return res.status(400).json({ error: 'A rejection reason is required.' });
  try {
    const enrollment = await prisma.achEnrollment.findUnique({ where: { professionalId: String(req.params.professionalId || '') } });
    if (!enrollment) return res.status(404).json({ error: 'ACH enrollment not found' });
    const updated = await prisma.achEnrollment.update({ where: { id: enrollment.id }, data: { status: 'REJECTED', rejectedAt: new Date(), rejectionReason: reason.data, verifiedAt: null, verifiedByUserId: null } });
    await createAchAuditEvent({ enrollmentId: updated.id, actorUserId: req.authUser!.userId, action: 'REJECTED', metadataJson: { reason: reason.data }, req });
    await createWorkerNotification({ professionalId: String(req.params.professionalId || ''), type: NotificationType.ACH_ENROLLMENT_UPDATE_REQUESTED, title: 'ACH enrollment needs an update', message: 'Please review the ACH enrollment feedback in your worker portal and submit corrected information.' });
    return res.json({ data: { status: updated.status } });
  } catch (error) {
    console.error('POST /api/admin/workers/:professionalId/ach/reject error:', error);
    return res.status(500).json({ error: 'Failed to reject ACH enrollment' });
  }
});

app.post('/api/admin/workers/:professionalId/ach/request-update', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  if (!(await requireAchPayrollAdmin(req, res))) return;
  try {
    const enrollment = await prisma.achEnrollment.findUnique({ where: { professionalId: String(req.params.professionalId || '') } });
    if (!enrollment) return res.status(404).json({ error: 'ACH enrollment not found' });
    const updated = await prisma.achEnrollment.update({ where: { id: enrollment.id }, data: { status: 'UPDATE_REQUESTED' } });
    await createAchAuditEvent({ enrollmentId: updated.id, actorUserId: req.authUser!.userId, action: 'UPDATE_REQUESTED', metadataJson: {}, req });
    await createWorkerNotification({ professionalId: String(req.params.professionalId || ''), type: NotificationType.ACH_ENROLLMENT_UPDATE_REQUESTED, title: 'ACH information update requested', message: 'Payroll requested an updated direct deposit authorization in your worker portal.' });
    return res.json({ data: { status: updated.status } });
  } catch (error) {
    console.error('POST /api/admin/workers/:professionalId/ach/request-update error:', error);
    return res.status(500).json({ error: 'Failed to request ACH update' });
  }
});

app.post('/api/admin/workers/:professionalId/reset-password', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  const parsed = adminResetWorkerPasswordSchema.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  try {
    const professionalId = String(req.params.professionalId || '');

    if (!professionalId) {
      return res.status(400).json({ error: 'professionalId is required' });
    }

    const worker = await prisma.professionalProfile.findUnique({
      where: { id: professionalId },
      include: {
        user: true,
      },
    });

    if (!worker) {
      return res.status(404).json({ error: 'Worker not found' });
    }

    if (worker.user.isSystemUser) {
      return res.status(403).json({ error: 'System user password cannot be reset here.' });
    }

    const passwordHash = await hashPassword(parsed.data.newPassword);

    await prisma.user.update({
      where: { id: worker.userId },
      data: { passwordHash },
    });

    await createAdminAuditLog({
      actorUserId: (req as AuthedRequest).authUser?.userId,
      action: 'WORKER_PASSWORD_RESET',
      entityType: 'ProfessionalProfile',
      entityId: worker.id,
      summary: `Admin reset password for worker ${worker.user.email}`,
      detailsJson: { workerEmail: worker.user.email },
    });

    return res.json({
      data: {
        ok: true,
        workerId: worker.id,
        email: worker.user.email,
      },
    });
  } catch (error) {
    console.error('POST /api/admin/workers/:professionalId/reset-password error:', error);
    return res.status(500).json({ error: 'Failed to reset worker password' });
  }
});

app.put('/api/admin/workers/:professionalId/pay-rates', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  const parsed = updateWorkerPayRatesSchema.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  try {
    const professionalId = String(req.params.professionalId || '');

    if (!professionalId) {
      return res.status(400).json({ error: 'professionalId is required' });
    }

    const updated = await prisma.professionalProfile.update({
      where: { id: professionalId },
      data: {
        regularPayRateCents: parsed.data.regularPayRateCents ?? null,
        overtimePayRateCents: parsed.data.overtimePayRateCents ?? null,
        doublePayRateCents: parsed.data.doublePayRateCents ?? null,
      },
      select: {
        id: true,
        regularPayRateCents: true,
        overtimePayRateCents: true,
        doublePayRateCents: true,
        payrollActivatedAt: true,
      },
    });

    let payrollSynchronized = false;
    let payrollSyncWarning: string | null = null;
    if (updated.payrollActivatedAt) {
      try {
        await provisionApprovedWorkerInPayroll(professionalId);
        payrollSynchronized = true;
      } catch (error: any) {
        payrollSyncWarning = error?.message || 'Payroll synchronization failed';
        console.error('Worker pay rates saved but payroll synchronization failed:', error);
      }
    }

    res.json({ data: updated, payrollSynchronized, payrollSyncWarning });
  } catch (error) {
    console.error('PUT /api/admin/workers/:professionalId/pay-rates error:', error);
    res.status(500).json({ error: 'Failed to update worker pay rates' });
  }
});

app.post('/api/admin/workers/:professionalId/ica-signed', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const professionalId = String(req.params.professionalId || '');

    if (!professionalId) {
      return res.status(400).json({ error: 'professionalId is required' });
    }

    const agreement = await prisma.professionalAgreement.findFirst({
      where: {
        professionalId,
        agreementType: 'ICA',
      },
      orderBy: {
        createdAt: 'desc',
      },
    });

    if (!agreement) {
      return res.status(404).json({ error: 'ICA agreement not found' });
    }

    const updated = await prisma.professionalAgreement.update({
      where: { id: agreement.id },
      data: {
        status: 'SIGNED',
        signedAt: new Date(),
      },
    });

    await createWorkerNotification({
      professionalId,
      type: 'GENERAL',
      title: 'ICA signed and approved',
      message: 'Your Independent Contractor Agreement has been completed. You can now begin requesting shifts.',
    });

    await createAdminAuditLog({
      actorUserId: (req as AuthedRequest).authUser?.userId,
      action: 'ICA_MARKED_SIGNED',
      entityType: 'ProfessionalProfile',
      entityId: professionalId,
      summary: 'Admin marked worker ICA as signed',
      detailsJson: { agreementId: updated.id },
    });

    res.json({ data: updated });
  } catch (error) {
    console.error('POST /api/admin/workers/:professionalId/ica-signed error:', error);
    res.status(500).json({ error: 'Failed to mark ICA as signed' });
  }
});

app.post('/api/admin/workers/:professionalId/ica-sent', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const professionalId = String(req.params.professionalId || '');

    if (!professionalId) {
      return res.status(400).json({ error: 'professionalId is required' });
    }

    let agreement = await prisma.professionalAgreement.findFirst({
      where: {
        professionalId,
        agreementType: 'ICA',
      },
      orderBy: {
        createdAt: 'desc',
      },
    });
    const profile = await prisma.professionalProfile.findUnique({ where: { id: professionalId }, include: { user: true, documents: true } });
    if (!profile) return res.status(404).json({ error: 'Professional profile not found' });
    if (!profile.approvedByWezen) return res.status(409).json({ error: 'Approve the professional by Wezen before sending the ICA.' });
    if ([profile.regularPayRateCents, profile.overtimePayRateCents, profile.doublePayRateCents].some((rate) => rate == null)) {
      return res.status(409).json({ error: 'Save all three ICA pay rates before sending the agreement.' });
    }
    const currentDocuments = getCurrentDocumentsByCategory(profile.documents);
    if (currentDocuments.length === 0 || currentDocuments.some((document) => document.status !== 'APPROVED')) {
      return res.status(409).json({ error: 'Approve the professional documents before sending the ICA.' });
    }
    if (!agreement) agreement = await prisma.professionalAgreement.create({ data: { professionalId, agreementType: 'ICA' } });
    if (agreement.status === 'SIGNED') return res.status(409).json({ error: 'This professional has already signed the ICA.' });
    const sentAt = new Date();
    const snapshot = {
      agreementId: agreement.id,
      role: profile.role,
      workerName: `${profile.user.firstName || ''} ${profile.user.lastName || ''}`.trim(),
      workerEmail: profile.user.email,
      address: [profile.addressLine1, profile.addressLine2, profile.city, profile.state, profile.zipCode].filter(Boolean).join(', '),
      regularPayRateCents: profile.regularPayRateCents!, overtimePayRateCents: profile.overtimePayRateCents!, doublePayRateCents: profile.doublePayRateCents!, sentAt,
    };
    const unsignedPdf = await createUnsignedIca(snapshot);
    agreement = await prisma.professionalAgreement.update({ where: { id: agreement.id }, data: {
      status: 'SENT', sentAt, sentByUserId: req.authUser!.userId, roleSnapshot: profile.role, templateVersion: ICA_TEMPLATE_VERSION,
      unsignedDocumentHash: sha256(unsignedPdf), regularPayRateCents: profile.regularPayRateCents, overtimePayRateCents: profile.overtimePayRateCents,
      doublePayRateCents: profile.doublePayRateCents, signedAt: null, signerName: null, signerEmail: null,
    } });

    await createWorkerNotification({
      professionalId,
      type: 'GENERAL',
      title: 'ICA sent for signature',
      message: 'Your Independent Contractor Agreement is ready. Review and sign it securely in your Wezen professional portal.',
    });

    await createAdminAuditLog({
      actorUserId: (req as AuthedRequest).authUser?.userId,
      action: 'ICA_MARKED_SENT',
      entityType: 'ProfessionalProfile',
      entityId: professionalId,
      summary: 'Admin issued worker ICA for native electronic signature',
      detailsJson: { agreementId: agreement.id, status: agreement.status, role: profile.role, unsignedDocumentHash: agreement.unsignedDocumentHash },
    });

    const webBaseUrl = process.env.FRONTEND_URL || 'http://localhost:3001';
    let emailWarning: string | null = null;
    try {
      await sendEmail({ to: profile.user.email, subject: 'Your Wezen Staffing ICA is ready to sign', html: `<p>Hello ${profile.user.firstName || ''},</p><p>Your Independent Contractor Agreement is ready. Review and sign it securely in your Wezen portal.</p><p><a href="${webBaseUrl}/worker/agreements">Review and sign ICA</a></p>`, text: `Your Independent Contractor Agreement is ready: ${webBaseUrl}/worker/agreements` });
    } catch (emailError: any) {
      emailWarning = emailError?.message || 'The ICA was issued, but the email could not be sent.';
      console.error('ICA issued but notification email failed:', emailError);
    }

    res.json({ data: agreement, emailWarning });
  } catch (error) {
    console.error('POST /api/admin/workers/:professionalId/ica-sent error:', error);
    res.status(500).json({ error: 'Failed to mark ICA as sent' });
  }
});

app.get('/api/admin/workers/:professionalId/documents', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const professionalId = String(req.params.professionalId || '');

    if (!professionalId) {
      return res.status(400).json({ error: 'professionalId is required' });
    }

    const documents = await prisma.professionalDocument.findMany({
      where: { professionalId },
      orderBy: [{ createdAt: 'desc' }],
      select: {
        id: true,
        name: true,
        category: true,
        status: true,
        fileUrl: true,
        createdAt: true,
      },
    });

    res.json({ data: documents });
  } catch (error) {
    console.error('GET /api/admin/workers/:professionalId/documents error:', error);
    res.status(500).json({ error: 'Failed to fetch worker documents' });
  }
});


app.post('/api/admin/workers/:professionalId/documents/upload', upload.single('file'), requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const professionalId = String(req.params.professionalId || '');
    const category = normalizeDocumentCategory(req.body.category);
    const name = String(req.body.name || '').trim();
    const expiresAtRaw = String(req.body.expiresAt || '').trim();
    const replaceExisting = String(req.body.replaceExisting || '').toLowerCase() === 'true';

    if (!professionalId) {
      return res.status(400).json({ error: 'professionalId is required' });
    }

    if (!category) {
      return res.status(400).json({ error: 'category is required' });
    }

    if (!acceptedDocumentCategories.has(category)) {
      return res.status(400).json({ error: 'Unsupported document category' });
    }

    if (!req.file) {
      return res.status(400).json({ error: 'file is required' });
    }

    let expiresAt: Date | null = null;

    if (expiresAtRaw) {
      const parsedDate = new Date(`${expiresAtRaw}T12:00:00.000Z`);
      if (Number.isNaN(parsedDate.getTime())) {
        return res.status(400).json({ error: 'expiresAt must be a valid date' });
      }
      expiresAt = parsedDate;
    }

    const professional = await prisma.professionalProfile.findUnique({
      where: { id: professionalId },
      include: { user: true },
    });

    if (!professional) {
      return res.status(404).json({ error: 'Worker not found' });
    }

    const originalExt = path.extname(req.file.originalname || '');
    const rawUploadedName = name || req.file.originalname;
    const uploadedName =
      originalExt && !path.extname(rawUploadedName)
        ? `${rawUploadedName}${originalExt}`
        : rawUploadedName;

    const uploaded = await uploadFileToCandidateFolder({
      firstName: professional.user.firstName,
      lastName: professional.user.lastName,
      professionalId,
      originalFileName: uploadedName,
      localFilePath: req.file.path,
      mimeType: req.file.mimetype,
    });

    if (replaceExisting) {
      const existingDocs = await prisma.professionalDocument.findMany({
        where: {
          professionalId,
          category: category as any,
          status: { notIn: ['REJECTED', 'EXPIRED'] },
        },
      });

      await Promise.all(
        existingDocs.map((existingDoc) => {
          const parsedName = path.parse(existingDoc.name);
          const oldName = existingDoc.name.includes('-old')
            ? existingDoc.name
            : `${parsedName.name}-old${parsedName.ext}`;

          return prisma.professionalDocument.update({
            where: { id: existingDoc.id },
            data: {
              name: oldName,
              status: 'EXPIRED',
              notes: `Superseded by newer upload on ${new Date().toLocaleDateString('en-US')}.`,
            },
          });
        })
      );
    }

    const document = await prisma.professionalDocument.create({
      data: {
        professionalId,
        uploadedByUserId: req.authUser!.userId,
        category: category as any,
        name: uploadedName,
        fileUrl: uploaded.webUrl,
        storageProvider: 'ONEDRIVE',
        oneDriveItemId: uploaded.itemId,
        oneDriveWebUrl: uploaded.webUrl,
        oneDrivePath: `${uploaded.folderPath}/${uploaded.name}`,
        oneDriveFolder: uploaded.folderPath,
        mimeType: req.file.mimetype || null,
        status: 'APPROVED',
        expiresAt,
      },
    });

    try {
      await createAdminAuditLog({
        actorUserId: req.authUser!.userId,
        action: 'ADMIN_DOCUMENT_UPLOADED',
        entityType: 'ProfessionalDocument',
        entityId: document.id,
        summary: `Admin uploaded ${category} for worker ${professional.user.email}`,
        detailsJson: {
          professionalId,
          workerEmail: professional.user.email,
          category,
          replaceExisting,
        },
      });
    } catch (auditError) {
      console.error('Admin document upload audit log failed:', auditError);
    }

    return res.status(201).json({ data: document });
  } catch (error) {
    console.error('POST /api/admin/workers/:professionalId/documents/upload error:', error);
    return res.status(500).json({ error: 'Failed to upload worker document' });
  }
});

app.post('/api/admin/documents/:documentId/approve', requireRole('INTERNAL_ADMIN'), async (req, res) => {
  try {
    const documentId = String(req.params.documentId || '');

    if (!documentId) {
      return res.status(400).json({ error: 'documentId is required' });
    }

    const updated = await prisma.professionalDocument.update({
      where: { id: documentId },
      data: {
        status: 'APPROVED',
        notes: null,
      },
      include: {
        professional: {
          include: {
            user: true,
          },
        },
      },
    });

    try {
      await createWorkerNotification({
        professionalId: updated.professionalId,
        type: 'GENERAL',
        title: 'Document approved',
        message: 'A document you submitted has been approved. Open Documents to see the updated status.',
      });
    } catch (notificationError) {
      console.error('Worker document approved notification failed:', notificationError);
    }

    const profile = await prisma.professionalProfile.findUnique({
      where: { id: updated.professionalId },
      include: {
        documents: true,
        agreements: true,
      },
    });

    try {
      const workerEmail = updated.professional.user.email;
      const workerName =
        `${updated.professional.user.firstName || ''} ${updated.professional.user.lastName || ''}`.trim() ||
        workerEmail ||
        'Professional';

      if (workerEmail) {
        await sendEmail({
          to: workerEmail,
          subject: `Document approved: ${updated.name}`,
          html: `
            <h2>Document approved</h2>
            <p>Hello ${workerName},</p>
            <p>Your document has been approved by Wezen Staffing.</p>
            <p><strong>Document:</strong> ${updated.name}</p>
            <p><strong>Category:</strong> ${updated.category}</p>
            <p><strong>Status:</strong> ${updated.status}</p>
          `,
          text: [
            `Hello ${workerName},`,
            'Your document has been approved by Wezen Staffing.',
            `Document: ${updated.name}`,
            `Category: ${updated.category}`,
            `Status: ${updated.status}`,
          ].join('\n'),
        });
      }
    } catch (workerEmailError) {
      console.error('Worker document approved email failed:', workerEmailError);
    }

    if (profile) {
      const ica = profile.agreements.find((agreement) => agreement.agreementType === 'ICA');

      const requiredCategories = ['LICENSE', 'CPR', 'PHYSICAL', 'TB_REPORT', 'ID'];
      const hasAllRequiredDocs = requiredCategories.every((category) => {
        const doc = profile.documents.find((item) => item.category === category);
        return !!doc && doc.status === 'APPROVED';
      });

      if (hasAllRequiredDocs && (!ica || ica.status !== 'SIGNED')) {
        const existingAgreementReadyNotification = await prisma.workerNotification.findFirst({ 
         where: { 
	  professionalId: updated.professionalId,
          title: 'Agreement ready to sign',
          isRead: false,
	},
    orderBy: {
      createdAt: 'desc',
    },
        });
	if (!existingAgreementReadyNotification) {
    await createWorkerNotification({
      professionalId: updated.professionalId,
      type: 'GENERAL',
      title: 'Agreement ready to sign',
      message: 'Your required documents are approved. Please review and sign your Independent Contractor Agreement.',
    });
  }
      }
    }

    await createAdminAuditLog({
      actorUserId: (req as AuthedRequest).authUser?.userId,
      action: 'DOCUMENT_APPROVED',
      entityType: 'ProfessionalDocument',
      entityId: updated.id,
      summary: `Admin approved document ${updated.name}`,
      detailsJson: {
        professionalId: updated.professionalId,
        category: updated.category,
        workerEmail: updated.professional.user.email,
      },
    });

    res.json({ data: updated });
  } catch (error) {
    console.error('POST /api/admin/documents/:documentId/approve error:', error);
    res.status(500).json({ error: 'Failed to approve document' });
  }
});

app.post('/api/admin/documents/:documentId/reject', requireRole('INTERNAL_ADMIN'), async (req, res) => {
  const parsed = adminRejectDocumentSchema.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  try {
    const documentId = String(req.params.documentId || '');

    if (!documentId) {
      return res.status(400).json({ error: 'documentId is required' });
    }

    const updated = await prisma.professionalDocument.update({
      where: { id: documentId },
      data: {
        status: 'REJECTED',
        notes: parsed.data.notes,
      },
    });

    await createWorkerNotification({
  professionalId: updated.professionalId,
  type: 'DOCUMENT_REJECTED',
  title: 'Document rejected',
  message: `Your document "${updated.name}" was rejected. Please review the rejection reason and upload an updated file.`,
});

    await createAdminAuditLog({
      actorUserId: (req as AuthedRequest).authUser?.userId,
      action: 'DOCUMENT_REJECTED',
      entityType: 'ProfessionalDocument',
      entityId: updated.id,
      summary: `Admin rejected document ${updated.name}`,
      detailsJson: {
        professionalId: updated.professionalId,
        category: updated.category,
        reason: parsed.data.notes,
      },
    });

    res.json({ data: updated });
  } catch (error) {
    console.error('POST /api/admin/documents/:documentId/reject error:', error);
    res.status(500).json({ error: 'Failed to reject document' });
  }
});

async function provisionApprovedWorkerInPayroll(professionalId: string) {
  const apiUrl = String(process.env.PAYROLL_API_URL || 'https://api.payroll.wezenstaffing.com').replace(/\/+$/, '');
  const secret = String(process.env.PAYROLL_INTEGRATION_SECRET || '');
  if (!secret) throw new Error('PAYROLL_INTEGRATION_SECRET is not configured');
  const worker = await prisma.professionalProfile.findUnique({ where: { id: professionalId }, include: { user: true } });
  if (!worker || !worker.user.workerCode) throw new Error('Approved worker or employee code is missing');
  const response = await fetch(`${apiUrl}/api/integrations/staffing/employee`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-integration-secret': secret },
    body: JSON.stringify({
      email: worker.user.email,
      legalName: [worker.user.firstName, worker.user.lastName].filter(Boolean).join(' ').trim(),
      employeeCode: worker.user.workerCode,
      title: worker.role,
      hourlyRateCents: worker.regularPayRateCents ?? worker.hourlyRateCents,
      addressLine1: worker.addressLine1,
      addressLine2: worker.addressLine2,
      city: worker.city,
      state: worker.state,
      zip: worker.zipCode,
      staffingProfessionalId: worker.id,
    }),
  });
  const result: any = await response.json().catch(() => null);
  if (!response.ok) throw new Error(result?.error || `Payroll provisioning failed (${response.status})`);
  return result;
}

function authorizedPayrollIntegration(req: express.Request) {
  const expected = Buffer.from(String(process.env.PAYROLL_INTEGRATION_SECRET || ''));
  const received = Buffer.from(String(req.headers['x-integration-secret'] || ''));
  return expected.length > 0 && expected.length === received.length && timingSafeEqual(expected, received);
}

app.post('/api/integrations/payroll/activated', async (req, res) => {
  if (!authorizedPayrollIntegration(req)) return res.status(401).json({ error: 'Unauthorized integration request' });
  const professionalId = String(req.body?.staffingProfessionalId || '').trim();
  if (!professionalId) return res.status(400).json({ error: 'staffingProfessionalId is required' });
  try {
    const updated = await prisma.professionalProfile.update({
      where: { id: professionalId },
      data: { payrollActivatedAt: new Date() },
      select: { id: true, payrollActivatedAt: true },
    });
    return res.json({ ok: true, data: updated });
  } catch (error: any) {
    if (error?.code === 'P2025') return res.status(404).json({ error: 'Professional profile not found' });
    console.error('POST /api/integrations/payroll/activated error:', error);
    return res.status(500).json({ error: 'Failed to record payroll activation' });
  }
});

app.post('/api/admin/workers/:professionalId/approve', requireRole('INTERNAL_ADMIN'), async (req, res) => {
  try {
    const professionalId = String(req.params.professionalId || '');

    if (!professionalId) {
      return res.status(400).json({ error: 'professionalId is required' });
    }

     const worker = await prisma.professionalProfile.findUnique({
  where: { id: professionalId },
  include: {
    user: true,
  },
});

if (!worker) {
  return res.status(404).json({ error: 'Worker not found' });
}

if (worker.user.isSystemUser) {
  return res.status(403).json({
    error: 'System users cannot be modified through worker approval actions.',
  });
}

    const updated = await prisma.professionalProfile.update({
      where: { id: professionalId },
      data: {
        approvedByWezen: true,
        onboardingStatus: 'APPROVED',
      },
    });

    if (!worker.user.workerCode) {
      const existingUsers = await prisma.user.findMany({
        where: {
          workerCode: {
            not: null,
          },
        },
        select: {
          workerCode: true,
        },
      });

      let nextWorkerNumber = 100001;

      const numbers = existingUsers
        .map((item) => {
          const match = item.workerCode?.match(/WZN-(\d+)/);

          return match ? Number(match[1]) : null;
        })
        .filter((value): value is number => value !== null);

      if (numbers.length > 0) {
        nextWorkerNumber = Math.max(...numbers) + 1;
      }

      await prisma.user.update({
        where: {
          id: worker.user.id,
        },
        data: {
          workerCode: `WZN-${nextWorkerNumber}`,
        },
      });
    }

    await createWorkerNotification({
      professionalId,
      type: 'SHIFT_APPROVED',
      title: 'Profile approved by Wezen',
      message: 'Your profile has been approved by Wezen. You can now request available shifts.',
    });

    try {
      await sendEmail({
        to: worker.user.email,
        subject: 'Your Wezen Staffing profile is approved',
        html: `
          <h2>Your profile is approved</h2>
          <p>Your Wezen Staffing profile has been approved. You can now request available shifts.</p>
        `,
        text: 'Your Wezen Staffing profile has been approved. You can now request available shifts.',
      });
    } catch (emailError) {
      console.error('Worker approved by Wezen email failed:', emailError);
    }

    await createAdminAuditLog({
      actorUserId: (req as AuthedRequest).authUser?.userId,
      action: 'WORKER_APPROVED',
      entityType: 'ProfessionalProfile',
      entityId: professionalId,
      summary: `Admin approved worker ${worker.user.email}`,
      detailsJson: { workerEmail: worker.user.email },
    });

    res.json({ data: updated });
  } catch (error) {
    console.error('POST /api/admin/workers/:professionalId/approve error:', error);
    res.status(500).json({ error: 'Failed to approve worker' });
  }
});

app.post('/api/admin/workers/:professionalId/payroll-activation', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const professionalId = String(req.params.professionalId || '');
    const worker = await prisma.professionalProfile.findUnique({ where: { id: professionalId }, include: { user: true } });
    if (!worker) return res.status(404).json({ error: 'Worker not found' });
    if (!worker.approvedByWezen) return res.status(409).json({ error: 'Approve the worker by Wezen before sending payroll activation' });
    if (!worker.user.workerCode) return res.status(409).json({ error: 'Assign an employee code before sending payroll activation' });
    if (worker.user.isSystemUser) return res.status(403).json({ error: 'System users cannot receive payroll activation' });
    const eligibility = await getWorkerEligibility(professionalId);
    const documentReasons = eligibility.reasons.filter((reason) => reason.toLowerCase().includes('document'));
    if (documentReasons.length) return res.status(409).json({ error: `Approve required documents first: ${documentReasons.join('; ')}` });

    const result = await provisionApprovedWorkerInPayroll(professionalId);
    const updated = await prisma.professionalProfile.update({
      where: { id: professionalId },
      data: {
        payrollActivationSentAt: result.invitationSent ? new Date() : worker.payrollActivationSentAt,
        payrollActivatedAt: result.activated ? new Date() : worker.payrollActivatedAt,
      },
      select: { payrollActivationSentAt: true, payrollActivatedAt: true },
    });
    await createAdminAuditLog({
      actorUserId: req.authUser?.userId,
      action: result.activated ? 'PAYROLL_ACTIVATION_CONFIRMED' : 'PAYROLL_ACTIVATION_SENT', entityType: 'ProfessionalProfile', entityId: professionalId,
      summary: result.activated ? `Confirmed payroll activation for ${worker.user.email}` : `Sent payroll activation to ${worker.user.email}`,
      detailsJson: { email: worker.user.email, employeeCode: worker.user.workerCode, invitationSent: result.invitationSent, activated: result.activated },
    });
    return res.json({ data: updated, payrollProvisioning: result });
  } catch (error: any) {
    console.error('POST /api/admin/workers/:professionalId/payroll-activation error:', error);
    return res.status(500).json({ error: error?.message || 'Failed to send payroll activation' });
  }
});

app.post('/api/admin/workers/:professionalId/unapprove', requireRole('INTERNAL_ADMIN'), async (req, res) => {
  try {
    const professionalId = String(req.params.professionalId || '');

    if (!professionalId) {
      return res.status(400).json({ error: 'professionalId is required' });
    }

    const worker = await prisma.professionalProfile.findUnique({
  where: { id: professionalId },
  include: {
    user: true,
  },
});

if (!worker) {
  return res.status(404).json({ error: 'Worker not found' });
}

if (worker.user.isSystemUser) {
  return res.status(403).json({
    error: 'System users cannot be moved under review.',
  });
}

    const updated = await prisma.professionalProfile.update({
      where: { id: professionalId },
      data: {
        approvedByWezen: false,
        onboardingStatus: 'UNDER_REVIEW',
      },
    });

    await createWorkerNotification({
      professionalId,
      type: 'GENERAL',
      title: 'Profile moved under review',
      message: 'Your Wezen Staffing profile has been moved back under review. Wezen Staffing will follow up if anything else is needed.',
    });

    try {
      await sendEmail({
        to: worker.user.email,
        subject: 'Your Wezen Staffing profile is under review',
        html: `
          <h2>Profile moved under review</h2>
          <p>Your Wezen Staffing profile has been moved back under review.</p>
          <p>Wezen Staffing will follow up if anything else is needed.</p>
        `,
        text: [
          'Your Wezen Staffing profile has been moved back under review.',
          'Wezen Staffing will follow up if anything else is needed.',
        ].join('\n'),
      });
    } catch (emailError) {
      console.error('Worker moved under review email failed:', emailError);
    }

    await createAdminAuditLog({
      actorUserId: (req as AuthedRequest).authUser?.userId,
      action: 'WORKER_UNAPPROVED',
      entityType: 'ProfessionalProfile',
      entityId: professionalId,
      summary: `Admin moved worker ${worker.user.email} under review`,
      detailsJson: { workerEmail: worker.user.email },
    });

    res.json({ data: updated });
  } catch (error) {
    console.error('POST /api/admin/workers/:professionalId/unapprove error:', error);
    res.status(500).json({ error: 'Failed to unapprove worker' });
  }
});

const adminRejectWorkerSchema = z.object({
  reason: z.string().min(1),
});

app.post('/api/admin/workers/:professionalId/reject', requireRole('INTERNAL_ADMIN'), async (req, res) => {
  const parsed = adminRejectWorkerSchema.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  try {
    const professionalId = String(req.params.professionalId || '');

    if (!professionalId) {
      return res.status(400).json({ error: 'professionalId is required' });
    }

    const worker = await prisma.professionalProfile.findUnique({
      where: { id: professionalId },
      include: {
        user: true,
      },
    });

    if (!worker) {
      return res.status(404).json({ error: 'Worker not found' });
    }

    if (worker.user.isSystemUser) {
  return res.status(403).json({
    error: 'System users cannot be rejected.',
  });
}

    const updated = await prisma.professionalProfile.update({
      where: { id: professionalId },
      data: {
        approvedByWezen: false,
        onboardingStatus: 'REJECTED',
      },
    });

    await createWorkerNotification({
      professionalId,
      type: 'GENERAL',
      title: 'Profile rejected',
      message: `Your profile was rejected by Wezen Staffing. Reason: ${parsed.data.reason}`,
    });

    await createAdminAuditLog({
      actorUserId: (req as AuthedRequest).authUser?.userId,
      action: 'WORKER_REJECTED',
      entityType: 'ProfessionalProfile',
      entityId: professionalId,
      summary: `Admin rejected worker ${worker.user.email}`,
      detailsJson: { workerEmail: worker.user.email, reason: parsed.data.reason },
    });

    res.json({
      data: {
        id: updated.id,
        approvedByWezen: updated.approvedByWezen,
        onboardingStatus: updated.onboardingStatus,
      },
    });
  } catch (error) {
    console.error('POST /api/admin/workers/:professionalId/reject error:', error);
    res.status(500).json({ error: 'Failed to reject worker' });
  }
});

app.put('/api/admin/workers/:professionalId/test-account', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    if (!(await requireDefaultInternalAdmin(req, res))) return;
    const professionalId = String(req.params.professionalId || '');
    const isTestAccount = req.body?.isTestAccount;
    if (typeof isTestAccount !== 'boolean') {
      return res.status(400).json({ error: 'isTestAccount must be true or false' });
    }
    const worker = await prisma.professionalProfile.findUnique({ where: { id: professionalId }, include: { user: true } });
    if (!worker) return res.status(404).json({ error: 'Worker not found' });
    if (worker.user.isSystemUser) return res.status(403).json({ error: 'System users cannot be marked as test accounts' });

    const updated = await prisma.professionalProfile.update({ where: { id: professionalId }, data: { isTestAccount } });
    await createAdminAuditLog({
      actorUserId: req.authUser?.userId,
      action: isTestAccount ? 'WORKER_MARKED_TEST' : 'WORKER_UNMARKED_TEST',
      entityType: 'ProfessionalProfile', entityId: professionalId,
      summary: `${worker.user.email} ${isTestAccount ? 'marked as' : 'removed from'} test account status`,
      detailsJson: { email: worker.user.email, isTestAccount },
    });
    return res.json({ data: { id: updated.id, isTestAccount: updated.isTestAccount } });
  } catch (error) {
    console.error('PUT /api/admin/workers/:professionalId/test-account error:', error);
    return res.status(500).json({ error: 'Failed to update test account status' });
  }
});

app.delete('/api/admin/workers/:professionalId', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    if (!(await requireDefaultInternalAdmin(req, res))) return;
    const professionalId = String(req.params.professionalId || '');

    if (!professionalId) {
      return res.status(400).json({ error: 'professionalId is required' });
    }

    const worker = await prisma.professionalProfile.findUnique({
      where: { id: professionalId },
      include: {
        user: true,
        documents: true,
        agreements: true,
        requests: true,
        notifications: true,
        facilityDnrs: true,
      },
    });

    if (!worker) {
      return res.status(404).json({ error: 'Worker not found' });
    }
    if (worker.user.role === 'INTERNAL_ADMIN' && worker.user.isSystemUser) {
  return res.status(403).json({
    error: 'Core internal admin account cannot be deleted',
  });
}
    if (worker.requests.length > 0 && !worker.isTestAccount) {
      return res.status(400).json({
        error: 'This worker has shift history. Mark it as a Test account before using the deletion override.',
      });
    }

    const oneDriveFolders = [...new Set(worker.documents.map((document) => document.oneDriveFolder).filter((value): value is string => Boolean(value)))];
    const oneDriveItemIds = worker.documents.map((document) => document.oneDriveItemId).filter((value): value is string => Boolean(value));
    for (const folder of oneDriveFolders) {
      const usedByAnotherWorker = await prisma.professionalDocument.count({
        where: { oneDriveFolder: folder, professionalId: { not: professionalId } },
      });
      if (usedByAnotherWorker > 0) {
        return res.status(409).json({ error: `OneDrive folder is shared with another worker and was not deleted: ${folder}` });
      }
    }
    let deletedOneDriveDocumentCount = 0;
    let deletedOneDriveFolderCount = 0;
    if (oneDriveFolders.length) {
      for (const folder of oneDriveFolders) {
        if (await deleteOneDriveFolderByPath(folder)) {
          deletedOneDriveFolderCount += 1;
        }
      }
      deletedOneDriveDocumentCount = oneDriveItemIds.length;
    } else if (oneDriveItemIds.length) {
      const protectedDocuments = await prisma.professionalDocument.findMany({
        where: { professionalId: { not: professionalId }, oneDriveItemId: { not: null } },
        select: { oneDriveItemId: true },
      });
      const protectedItemIds = protectedDocuments.map((document) => document.oneDriveItemId).filter((value): value is string => Boolean(value));
      deletedOneDriveDocumentCount = await deleteOneDriveDocumentItems(oneDriveItemIds, protectedItemIds);
    }

    await prisma.professionalDocument.deleteMany({
      where: { professionalId },
    });

    await prisma.professionalAgreement.deleteMany({
      where: { professionalId },
    });

    await prisma.workerNotification.deleteMany({
      where: { professionalId },
    });

    await prisma.facilityDnr.deleteMany({
      where: { professionalId },
    });

    await prisma.professionalProfile.delete({
      where: { id: professionalId },
    });

    await prisma.user.delete({
      where: { id: worker.userId },
    });

    await createAdminAuditLog({
      actorUserId: req.authUser?.userId,
      action: 'WORKER_DELETED', entityType: 'ProfessionalProfile', entityId: professionalId,
      summary: `Deleted ${worker.isTestAccount ? 'test ' : ''}worker ${worker.user.email}`,
      detailsJson: { email: worker.user.email, isTestAccount: worker.isTestAccount, oneDriveFolders, deletedOneDriveDocumentCount, deletedOneDriveFolderCount },
    });

    res.json({
      data: {
        deletedProfessionalId: professionalId,
        deletedUserId: worker.userId,
        email: worker.user.email,
        deletedOneDriveDocumentCount,
        deletedOneDriveFolderCount,
        retainedOneDriveFolders: [],
      },
    });
  } catch (error) {
    console.error('DELETE /api/admin/workers/:professionalId error:', error);
    const message = error instanceof Error ? error.message : '';
    res.status(500).json({
      error: message.startsWith('Refusing to delete')
        ? message
        : message
          ? `Failed to delete worker: ${message}`
          : 'Failed to delete worker',
    });
  }
});

app.post('/api/shifts/:id/duplicate', async (req, res) => {
  try {
    const id = String(req.params.id || '');

    if (!id) {
      return res.status(400).json({ error: 'Shift id is required' });
    }

    const existing = await prisma.shift.findUnique({
      where: { id },
    });

    if (!existing) {
      return res.status(404).json({ error: 'Shift not found' });
    }

    const duplicated = await prisma.shift.create({
      data: {
        facilityId: existing.facilityId,
        role: existing.role,
        shiftType: existing.shiftType,
        date: existing.date,
        startTimeLabel: existing.startTimeLabel,
        endTimeLabel: existing.endTimeLabel,
        workersNeeded: existing.workersNeeded,
        specialInstructions: existing.specialInstructions,
        payRateCents: existing.payRateCents,
        status: 'OPEN',
      },
    });

    res.status(201).json({ data: duplicated });
  } catch (error) {
    console.error('POST /api/shifts/:id/duplicate error:', error);
    res.status(500).json({ error: 'Failed to duplicate shift' });
  }
});

app.get('/api/facility/shifts/:shiftId', requireRole('FACILITY_ADMIN', 'FACILITY_STAFF'), async (req: AuthedRequest, res) => {
  try {
    const shiftId = String(req.params.shiftId || '');
    const userId = req.authUser!.userId;
    const facilityId = await getFacilityIdForUser(userId);

    if (!shiftId) {
      return res.status(400).json({ error: 'shiftId is required' });
    }

    if (!facilityId) {
      return res.status(404).json({ error: 'Facility admin not found' });
    }

    const facilityStatus = await ensureFacilityIsActive(facilityId);
    if (!facilityStatus.ok) {
      clearAuthCookie(res);
      return res.status(403).json({ error: facilityStatus.error });
    }

    const shift = await prisma.shift.findUnique({
      where: { id: shiftId },
      include: {
        facility: true,
        requests: {
          include: {
            professional: {
              include: {
                user: true,
                documents: true,
              },
            },
          },
          orderBy: [{ requestedAt: 'desc' }],
        },
        invitations: {
          where: { status: 'DECLINED' },
          include: {
            professional: {
              include: {
                user: true,
              },
            },
          },
          orderBy: [{ respondedAt: 'desc' }],
        },
      },
    });

    if (!shift) {
      return res.status(404).json({ error: 'Shift not found' });
    }

    if (shift.facilityId !== facilityId) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const approvedCount = shift.requests.filter(
      (request) => request.status === 'APPROVED'
    ).length;

    const pendingCount = shift.requests.filter(
      (request) =>
        request.status === 'REQUESTED' || request.status === 'UNDER_REVIEW'
    ).length;

    const rejectedCount = shift.requests.filter(
      (request) => request.status === 'REJECTED'
    ).length;

    const workersNeeded = shift.workersNeeded;
    let fillStatus: 'OPEN' | 'PARTIAL' | 'FILLED' = 'OPEN';

    if (approvedCount > 0 && approvedCount < workersNeeded) {
      fillStatus = 'PARTIAL';
    }

    if (approvedCount >= workersNeeded) {
      fillStatus = 'FILLED';
    }

    res.json({
      data: {
        id: shift.id,
        facilityId: shift.facilityId,
        facilityName: shift.facility.name,
        role: shift.role,
        shiftType: shift.shiftType,
        date: shift.date,
        time: `${shift.startTimeLabel} - ${shift.endTimeLabel}`,
        workersNeeded,
        fillCount: approvedCount,
        pendingCount,
        rejectedCount,
        fillStatus,
        fillLabel: `${approvedCount}/${workersNeeded} filled`,
        status: shift.status,
        payRateLabel: shift.payRateCents
          ? `$${(shift.payRateCents / 100).toFixed(2)}/hr`
          : 'Rate not listed',
        specialInstructions: shift.specialInstructions,
        declinedInvitations: shift.invitations.map((invitation) => ({
          id: invitation.id,
          respondedAt: invitation.respondedAt,
          message: invitation.message,
          professional: {
            id: invitation.professional.id,
            firstName: invitation.professional.user.firstName,
            lastName: invitation.professional.user.lastName,
            email: invitation.professional.user.email,
            role: invitation.professional.role,
            city: invitation.professional.city,
            state: invitation.professional.state,
          },
        })),
        applicants: shift.requests.map((request) => ({
          id: request.id,
          status: request.status,
          requestedAt: request.requestedAt,
          reviewedAt: request.reviewedAt,
          professional: {
            id: request.professional.id,
            firstName: request.professional.user.firstName,
            lastName: request.professional.user.lastName,
            email: request.professional.user.email,
            role: request.professional.role,
            city: request.professional.city,
            state: request.professional.state,
            approvedDocCount: getCurrentDocumentsByCategory(request.professional.documents).filter(
              (doc) => doc.status === 'APPROVED' && !isDocumentExpired(doc)
            ).length,
            pendingDocCount: getCurrentDocumentsByCategory(request.professional.documents).filter(
              (doc) => doc.status === 'PENDING'
            ).length,
            rejectedDocCount: getCurrentDocumentsByCategory(request.professional.documents).filter(
              (doc) => doc.status === 'REJECTED'
            ).length,
            expiredDocCount: getCurrentDocumentsByCategory(request.professional.documents).filter(
              (doc) => doc.status === 'EXPIRED' || isDocumentExpired(doc)
            ).length,
          },
        })),
      },
    });
  } catch (error) {
    console.error('GET /api/facility/shifts/:shiftId error:', error);
    res.status(500).json({ error: 'Failed to fetch shift detail' });
  }
});

const facilityDnrSchema = z.object({
  professionalId: z.string().min(1),
  reason: z.string().optional(),
});

app.put('/api/facility/shifts/:id', requireRole('FACILITY_ADMIN', 'FACILITY_STAFF'), async (req: AuthedRequest, res) => {
  try {
    const shiftId = String(req.params.id);
    const userId = req.authUser!.userId;

    const facilityId = await getFacilityIdForUser(userId);
    if (!facilityId) {
      return res.status(404).json({ error: 'Facility admin not found' });
    }

    const shift = await prisma.shift.findUnique({
      where: { id: shiftId },
      include: { requests: true },
    });

    if (!shift) {
      return res.status(404).json({ error: 'Shift not found' });
    }

    if (shift.facilityId !== facilityId) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    // 🚫 Do NOT allow edits if already assigned
    const hasApproved = shift.requests.some(r => r.status === 'APPROVED');

    if (!['OPEN', 'INVITE_ONLY'].includes(shift.status) || hasApproved) {
      return res.status(400).json({
        error: 'Cannot edit shift after approvals. Cancel and recreate instead.',
      });
    }

    const updated = await prisma.shift.update({
      where: { id: shiftId },
      data: {
        role: req.body.role,
        shiftType: req.body.shiftType,
        date: new Date(`${req.body.date}T12:00:00.000Z`),
        startTimeLabel: req.body.startTimeLabel,
        endTimeLabel: req.body.endTimeLabel,
        workersNeeded: Number(req.body.workersNeeded),
        specialInstructions: req.body.specialInstructions ?? null,
      },
    });

    return res.json({ data: updated });

  } catch (error) {
    console.error('PUT /api/facility/shifts/:id error:', error);
    res.status(500).json({ error: 'Failed to update shift' });
  }
});

app.post('/api/facility/dnr', requireRole('FACILITY_ADMIN'), async (req: AuthedRequest, res) => {
  const parsed = facilityDnrSchema.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  try {
    const userId = req.authUser!.userId;
    const facilityId = await getFacilityIdForUser(userId);

    if (!facilityId) {
      return res.status(404).json({ error: 'Facility admin not found' });
    }

    const facilityStatus = await ensureFacilityIsActive(facilityId);
    if (!facilityStatus.ok) {
       clearAuthCookie(res);
       return res.status(403).json({ error: facilityStatus.error });
    }

    const created = await prisma.facilityDnr.upsert({
      where: {
        facilityId_professionalId: {
          facilityId,
          professionalId: parsed.data.professionalId,
        },
      },
      update: {
        reason: parsed.data.reason,
      },
      create: {
        facilityId,
        professionalId: parsed.data.professionalId,
        reason: parsed.data.reason,
      },
    });

    await createWorkerNotification({
      professionalId: parsed.data.professionalId,
      type: 'DNR_BLOCK',
      title: 'Facility restriction added',
      message: parsed.data.reason
        ? `A facility has restricted future shift requests. Reason: ${parsed.data.reason}`
        : 'A facility has restricted future shift requests.',
    });

    res.status(201).json({ data: created });
  } catch (error) {
    console.error('POST /api/facility/dnr error:', error);
    res.status(500).json({ error: 'Failed to add worker to DNR list' });
  }
});

app.post('/api/facility/change-password', requireRole('FACILITY_ADMIN'), async (req: AuthedRequest, res) => {
  const parsed = changePasswordSchema.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  try {
    const userId = req.authUser!.userId;

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        passwordHash: true,
        role: true,
      },
    });
    
    if (!user || user.role !== 'FACILITY_ADMIN') {
  return res.status(404).json({ error: 'Facility user not found' });
}

if (!user.passwordHash) {
  return res.status(400).json({ error: 'Password is not set for this account' });
}

const matches = await verifyPassword(parsed.data.currentPassword, user.passwordHash);

    if (!matches) {
      return res.status(400).json({ error: 'Current password is incorrect' });
    }

    const newPasswordHash = await hashPassword(parsed.data.newPassword);

    await prisma.user.update({
      where: { id: user.id },
      data: {
        passwordHash: newPasswordHash,
      },
    });

    res.json({ ok: true });
  } catch (error) {
    console.error('POST /api/facility/change-password error:', error);
    res.status(500).json({ error: 'Failed to change password' });
  }
});

app.delete('/api/facility/dnr', requireRole('FACILITY_ADMIN'), async (req: AuthedRequest, res) => {
  const professionalId = String(req.query.professionalId || '');

  if (!professionalId) {
    return res.status(400).json({ error: 'professionalId is required' });
  }

  try {
    const userId = req.authUser!.userId;
    const facilityId = await getFacilityIdForUser(userId);

    if (!facilityId) {
      return res.status(404).json({ error: 'Facility admin not found' });
    }

    const facilityStatus = await ensureFacilityIsActive(facilityId);
    if (!facilityStatus.ok) {
      clearAuthCookie(res);
      return res.status(403).json({ error: facilityStatus.error });
    }

    await prisma.facilityDnr.delete({
      where: {
        facilityId_professionalId: {
          facilityId,
          professionalId,
        },
      },
    });

    res.json({ ok: true });
  } catch (error) {
    console.error('DELETE /api/facility/dnr error:', error);
    res.status(500).json({ error: 'Failed to remove worker from DNR list' });
  }
});

app.get('/api/worker/shifts', requireRole('PROFESSIONAL'), async (req: AuthedRequest, res) => {
  try {
    const userId = req.authUser!.userId;
    const professionalId = await getProfessionalProfileIdForUser(userId);
    const role = req.query.role as ClinicianRole | undefined;
    const shiftType = req.query.shiftType as ShiftType | undefined;
    const radiusParam = String(req.query.radius || '');
    const location = String(req.query.location || '').trim();

    let radiusMiles: number | null = null;
    if (radiusParam) {
      const parsedRadius = Number(radiusParam.replace(/[^\d]/g, ''));
      radiusMiles = Number.isFinite(parsedRadius) && parsedRadius > 0 ? parsedRadius : null;
    }

    if (!professionalId) {
      return res.status(404).json({ error: 'Professional profile not found' });
    }

    const profile = await prisma.professionalProfile.findUnique({
      where: { id: professionalId },
      select: {
        city: true,
        state: true,
        zipCode: true,
        latitude: true,
        longitude: true,
        maxDistanceMiles: true,
        role: true,
      },
    });

    const shifts = await prisma.shift.findMany({
      where: {
        status: ShiftStatus.OPEN,
        facility: {
          isActive: true,
          ...(location
            ? {
                OR: [
                  { city: { contains: location, mode: 'insensitive' } },
                  { state: { contains: location, mode: 'insensitive' } },
                  { zipCode: { contains: location, mode: 'insensitive' } },
                  { name: { contains: location, mode: 'insensitive' } },
                ],
              }
            : {}),
        },
        role: role || profile?.role,
        ...(shiftType ? { shiftType } : {}),
        date: {
          gte: new Date(new Date().toDateString()),
        },
      },
      include: {
        facility: true,
        requests: {
          select: {
            status: true,
          },
        },
        _count: {
          select: { requests: true },
        },
      },
      orderBy: [{ date: 'asc' }, { createdAt: 'desc' }],
    });

    const dnrs = await prisma.facilityDnr.findMany({
      where: {
        professionalId,
      },
      select: {
        facilityId: true,
        reason: true,
      },
    });

    const dnrMap = new Map(dnrs.map((item) => [item.facilityId, item.reason || null]));

    const data = shifts.map((shift) => {
      const totalRequests = shift._count.requests;
      const approvedCount = shift.requests.filter(
        (request) => request.status === 'APPROVED'
      ).length;
      const pendingCount = shift.requests.filter(
        (request) =>
          request.status === 'REQUESTED' || request.status === 'UNDER_REVIEW'
      ).length;

      const workersNeeded = shift.workersNeeded;

      let fillStatus: 'OPEN' | 'PARTIAL' | 'FILLED' = 'OPEN';
      if (approvedCount > 0 && approvedCount < workersNeeded) {
        fillStatus = 'PARTIAL';
      }
      if (approvedCount >= workersNeeded) {
        fillStatus = 'FILLED';
      }

      const isBlockedByFacilityDnr = dnrMap.has(shift.facilityId);

      let distanceMiles: number | null = null;

      if (
        profile?.latitude != null &&
        profile?.longitude != null &&
        shift.facility.latitude != null &&
        shift.facility.longitude != null
      ) {
        distanceMiles = calculateDistanceMiles(
          profile.latitude,
          profile.longitude,
          shift.facility.latitude,
          shift.facility.longitude
        );

        distanceMiles = Math.round(distanceMiles * 10) / 10;
      }

      return {
        id: shift.id,
        role: shift.role,
        facilityId: shift.facilityId,
        facilityName: shift.facility.name,
        city: shift.facility.city,
        state: shift.facility.state,
        distanceMiles,
        shiftType: shift.shiftType,
        date: shift.date,
        time: `${shift.startTimeLabel} - ${shift.endTimeLabel}`,
        payRateLabel: shift.payRateCents
          ? `$${(shift.payRateCents / 100).toFixed(2)}/hr`
          : 'Rate not listed',
        applicants: totalRequests,
        workersNeeded,
        fillCount: approvedCount,
        pendingCount,
        fillStatus,
        fillLabel: `${approvedCount}/${workersNeeded} filled`,
        status: shift.status,
        isBlockedByFacilityDnr,
        blockReason: isBlockedByFacilityDnr
          ? dnrMap.get(shift.facilityId) || 'This facility has restricted future requests.'
          : null,
      };
    });

    let filtered = data;

    const effectiveRadius =
      radiusMiles ?? (profile?.maxDistanceMiles != null ? profile.maxDistanceMiles : null);

    if (effectiveRadius != null) {
      filtered = filtered.filter(
        (shift) => shift.distanceMiles == null || shift.distanceMiles <= effectiveRadius
      );
    }

    filtered.sort((a, b) => {
      if (a.distanceMiles == null && b.distanceMiles == null) {
        return new Date(a.date).getTime() - new Date(b.date).getTime();
      }
      if (a.distanceMiles == null) return 1;
      if (b.distanceMiles == null) return -1;
      return a.distanceMiles - b.distanceMiles;
    });

    res.json({ data: filtered });
  } catch (error) {
    console.error('GET /api/worker/shifts error:', error);
    res.status(500).json({ error: 'Failed to fetch worker shifts' });
  }
});

app.get('/api/worker/notifications', requireRole('PROFESSIONAL'), async (req: AuthedRequest, res) => {
  try {
    const userId = req.authUser!.userId;
    const professionalId = await getProfessionalProfileIdForUser(userId);

    if (!professionalId) {
      return res.status(404).json({ error: 'Professional profile not found' });
    }

    const notifications = await prisma.workerNotification.findMany({
      where: { professionalId },
      orderBy: [{ createdAt: 'desc' }],
    });

    res.json({
      data: notifications,
    });
  } catch (error) {
    console.error('GET /api/worker/notifications error:', error);
    res.status(500).json({ error: 'Failed to fetch worker notifications' });
  }
});

app.post('/api/worker/notifications/:id/read', requireRole('PROFESSIONAL'), async (req, res) => {
  try {
    const id = String(req.params.id || '');

    if (!id) {
      return res.status(400).json({ error: 'Notification id is required' });
    }

    const updated = await prisma.workerNotification.update({
      where: { id },
      data: { isRead: true },
    });

    res.json({ data: updated });
  } catch (error) {
    console.error('POST /api/worker/notifications/:id/read error:', error);
    res.status(500).json({ error: 'Failed to mark notification as read' });
  }
});

app.post('/api/shifts/:id/close', requireRole('FACILITY_ADMIN', 'FACILITY_STAFF'), async (req: AuthedRequest, res) => {
  try {
    const id = String(req.params.id || '');
    const userId = req.authUser!.userId;
    const facilityId = await getFacilityIdForUser(userId);

    if (!id) {
      return res.status(400).json({ error: 'Shift id is required' });
    }

    if (!facilityId) {
      return res.status(404).json({ error: 'Facility admin not found' });
    }

    const facilityStatus = await ensureFacilityIsActive(facilityId);
    if (!facilityStatus.ok) {
       clearAuthCookie(res);
       return res.status(403).json({ error: facilityStatus.error });
    }

    const existingShift = await prisma.shift.findUnique({
      where: { id },
      select: {
        id: true,
        facilityId: true,
      },
    });

    if (!existingShift) {
      return res.status(404).json({ error: 'Shift not found' });
    }

    if (existingShift.facilityId !== facilityId) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const updated = await prisma.shift.update({
      where: { id },
      data: {
        status: 'COMPLETED',
      },
    });

    res.json({ data: updated });
  } catch (error) {
    console.error('POST /api/shifts/:id/close error:', error);
    res.status(500).json({ error: 'Failed to close shift' });
  }
});

app.post('/api/shifts/:id/reopen', requireRole('FACILITY_ADMIN', 'FACILITY_STAFF'), async (req: AuthedRequest, res) => {
  try {
    const id = String(req.params.id || '');
    const userId = req.authUser!.userId;
    const facilityId = await getFacilityIdForUser(userId);

    if (!id) {
      return res.status(400).json({ error: 'Shift id is required' });
    }

    if (!facilityId) {
      return res.status(404).json({ error: 'Facility admin not found' });
    }

    const facilityStatus = await ensureFacilityIsActive(facilityId);
    if (!facilityStatus.ok) {
       clearAuthCookie(res);
       return res.status(403).json({ error: facilityStatus.error });
    }

    const existingShift = await prisma.shift.findUnique({
      where: { id },
      select: {
        id: true,
        facilityId: true,
      },
    });

    if (!existingShift) {
      return res.status(404).json({ error: 'Shift not found' });
    }

    if (existingShift.facilityId !== facilityId) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const result = await prisma.$transaction(async (tx) => {
      const deletedRequests = await tx.shiftRequest.deleteMany({
        where: { shiftId: id },
      });

      const updated = await tx.shift.update({
        where: { id },
        data: {
          status: 'OPEN',
        },
      });

      return {
        updated,
        deletedRequestCount: deletedRequests.count,
      };
    });

    res.json({ data: result.updated, deletedRequestCount: result.deletedRequestCount });
  } catch (error) {
    console.error('POST /api/shifts/:id/reopen error:', error);
    res.status(500).json({ error: 'Failed to reopen shift' });
  }
});

app.post('/api/shifts/:id/cancel', requireRole('FACILITY_ADMIN', 'FACILITY_STAFF'), async (req: AuthedRequest, res) => {
  try {
    const id = String(req.params.id || '');
    const userId = req.authUser!.userId;
    const facilityId = await getFacilityIdForUser(userId);

    if (!id) {
      return res.status(400).json({ error: 'Shift id is required' });
    }

    if (!facilityId) {
      return res.status(404).json({ error: 'Facility admin not found' });
    }

    const facilityStatus = await ensureFacilityIsActive(facilityId);
    if (!facilityStatus.ok) {
      clearAuthCookie(res);
      return res.status(403).json({ error: facilityStatus.error });
    }

    const existingShift = await prisma.shift.findUnique({
      where: { id },
      select: {
        id: true,
        facilityId: true,
        date: true,
        startTimeLabel: true,
        status: true,
      },
    });

    if (!existingShift) {
      return res.status(404).json({ error: 'Shift not found' });
    }

    if (existingShift.facilityId !== facilityId) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    if (existingShift.status === 'CANCELLED') {
      return res.json({
        data: existingShift,
      });
    }

    const shiftStart = buildShiftStartDate(existingShift.date, existingShift.startTimeLabel);
    const now = new Date();
    const diffMs = shiftStart.getTime() - now.getTime();
    const fourHoursMs = 4 * 60 * 60 * 1000;

    if (diffMs < fourHoursMs) {
      return res.status(400).json({
        error: 'Shifts cannot be cancelled within 4 hours of the start time. Please contact Wezen Staffing for assistance.',
      });
    }

    const updated = await prisma.shift.update({
      where: { id },
      data: {
        status: 'CANCELLED',
      },
    });

    const approvedRequests = await prisma.shiftRequest.findMany({
      where: {
        shiftId: id,
        status: {
          in: ['REQUESTED', 'UNDER_REVIEW', 'APPROVED', 'CANCELLATION_REQUESTED'],
        },
      },
      select: {
        professionalId: true,
        professional: {
          select: {
            user: {
              select: {
                email: true,
                firstName: true,
                lastName: true,
              },
            },
          },
        },
      },
    });

    await Promise.all(
      approvedRequests.map(async (request) => {
        await createWorkerNotification({
          professionalId: request.professionalId,
          type: 'GENERAL',
          title: 'Shift cancelled',
          message: 'A facility cancelled one of your approved shifts. Please check your schedule.',
        });

        const workerEmail = request.professional?.user?.email;
        if (workerEmail) {
          await sendEmail({
            to: workerEmail,
            subject: 'Shift cancelled by facility',
            html: '<h2>Shift cancelled</h2><p>A facility cancelled one of your shifts. Please check your Wezen Staffing schedule.</p>',
            text: 'Shift cancelled\nA facility cancelled one of your shifts. Please check your Wezen Staffing schedule.',
          });
        }
      })
    );

    await prisma.shiftRequest.updateMany({
      where: {
        shiftId: id,
        status: {
          in: ['REQUESTED', 'UNDER_REVIEW', 'APPROVED', 'CANCELLATION_REQUESTED'],
        },
      },
      data: {
        status: 'CANCELLED',
        reviewedAt: new Date(),
        reviewNotes: 'Shift cancelled by facility.',
      },
    });

    try {
      await sendFacilityShiftCancelledEmail(updated.id);
    } catch (emailError) {
      console.error('Facility shift cancelled email failed:', emailError);
    }

    res.json({ data: updated });
  } catch (error) {
    console.error('POST /api/shifts/:id/cancel error:', error);
    res.status(500).json({ error: 'Failed to cancel shift' });
  }
});


app.delete('/api/shifts/:id', requireRole('FACILITY_ADMIN', 'FACILITY_STAFF'), async (req: AuthedRequest, res) => {
  try {
    const id = String(req.params.id || '');
    const userId = req.authUser!.userId;
    const facilityId = await getFacilityIdForUser(userId);

    if (!id) return res.status(400).json({ error: 'Shift id is required' });
    if (!facilityId) return res.status(404).json({ error: 'Facility admin not found' });

    const shift = await prisma.shift.findUnique({
      where: { id },
      include: {
        requests: {
          select: { status: true },
        },
      },
    });

    if (!shift) return res.status(404).json({ error: 'Shift not found' });
    if (shift.facilityId !== facilityId) return res.status(403).json({ error: 'Forbidden' });

    const approvedCount = shift.requests.filter((r) => r.status === 'APPROVED').length;

    if (approvedCount > 0) {
      return res.status(400).json({
        error: 'This shift has approved workers and cannot be deleted. Please cancel it instead.',
      });
    }

    await prisma.shift.delete({ where: { id } });

    res.json({ data: { id, status: 'DELETED' } });
  } catch (error) {
    console.error('DELETE /api/shifts/:id error:', error);
    res.status(500).json({ error: 'Failed to delete shift' });
  }
});

app.get('/api/worker/notifications/unread-count', requireRole('PROFESSIONAL'), async (req: AuthedRequest, res) => {
  try {
    const userId = req.authUser!.userId;
    const professionalId = await getProfessionalProfileIdForUser(userId);

    if (!professionalId) {
      return res.status(404).json({ error: 'Professional profile not found' });
    }

    const count = await prisma.workerNotification.count({
      where: {
        professionalId,
        isRead: false,
      },
    });

    res.json({
      data: {
        unreadCount: count,
      },
    });
  } catch (error) {
    console.error('GET /api/worker/notifications/unread-count error:', error);
    res.status(500).json({ error: 'Failed to fetch unread notification count' });
  }
});

app.post('/api/worker/notifications/mark-all-read', requireRole('PROFESSIONAL'), async (req: AuthedRequest, res) => {
  try {
    const userId = req.authUser!.userId;
    const professionalId = await getProfessionalProfileIdForUser(userId);

    if (!professionalId) {
      return res.status(404).json({ error: 'Professional profile not found' });
    }

    await prisma.workerNotification.updateMany({
      where: {
        professionalId,
        isRead: false,
      },
      data: {
        isRead: true,
      },
    });

    res.json({ ok: true });
  } catch (error) {
    console.error('POST /api/worker/notifications/mark-all-read error:', error);
    res.status(500).json({ error: 'Failed to mark all notifications as read' });
  }
});



app.delete('/api/account', requireAuth, async (req: AuthedRequest, res) => {
  try {
    const userId = req.authUser!.userId;

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, role: true },
    });

    if (!user) {
      clearAuthCookie(res);
      return res.status(404).json({ error: 'User not found' });
    }

    await prisma.$transaction(async (tx) => {
      await tx.userDeviceToken.deleteMany({ where: { userId } });
      await tx.passwordResetToken.deleteMany({ where: { userId } });

      await tx.user.update({
        where: { id: userId },
        data: {
          email: `deleted-${userId}@deleted.wezenstaffing.local`,
          passwordHash: null,
          firstName: null,
          lastName: null,
          phone: null,
          notificationEmail: null,
          isActive: false,
          notifyNewWorkerSignup: false,
          notifyDocumentUploads: false,
          notifyAgreementSigned: false,
          notifyWorkerReadyForReview: false,
        },
      });
    });

    clearAuthCookie(res);

    return res.json({
      data: {
        deleted: true,
        userId,
      },
    });
  } catch (error) {
    console.error('DELETE /api/account error:', error);
    return res.status(500).json({ error: 'Failed to delete account' });
  }
});


app.post('/api/users/device-tokens', requireAuth, async (req: AuthedRequest, res) => {
  try {
    const userId = req.authUser!.userId;
    const token = String(req.body?.token || '').trim();
    const platform = String(req.body?.platform || '').trim() || null;

    if (!token) {
      return res.status(400).json({ error: 'Device token is required' });
    }

    const saved = await prisma.userDeviceToken.upsert({
      where: { token },
      update: {
        userId,
        platform,
        isActive: true,
      },
      create: {
        userId,
        token,
        platform,
      },
    });

    res.json({ data: saved });
  } catch (error) {
    console.error('POST /api/users/device-tokens error:', error);
    res.status(500).json({ error: 'Failed to save device token' });
  }
});

app.get('/api/facility/notifications', requireRole('FACILITY_ADMIN', 'FACILITY_STAFF'), async (req: AuthedRequest, res) => {
  try {
    const facilityId = await getFacilityIdForUser(req.authUser!.userId);

    if (!facilityId) {
      return res.status(404).json({ error: 'Facility admin not found' });
    }

    const notifications = await prisma.facilityNotification.findMany({
      where: { facilityId },
      orderBy: [{ createdAt: 'desc' }],
      take: 100,
    });

    res.json({ data: notifications });
  } catch (error) {
    console.error('GET /api/facility/notifications error:', error);
    res.status(500).json({ error: 'Failed to fetch facility notifications' });
  }
});

app.get('/api/facility/notifications/unread-count', requireRole('FACILITY_ADMIN', 'FACILITY_STAFF'), async (req: AuthedRequest, res) => {
  try {
    const facilityId = await getFacilityIdForUser(req.authUser!.userId);

    if (!facilityId) {
      return res.status(404).json({ error: 'Facility admin not found' });
    }

    const count = await prisma.facilityNotification.count({
      where: {
        facilityId,
        isRead: false,
      },
    });

    res.json({ data: { unreadCount: count, count } });
  } catch (error) {
    console.error('GET /api/facility/notifications/unread-count error:', error);
    res.status(500).json({ error: 'Failed to fetch facility unread count' });
  }
});

app.post('/api/facility/notifications/:id/read', requireRole('FACILITY_ADMIN', 'FACILITY_STAFF'), async (req: AuthedRequest, res) => {
  try {
    const id = String(req.params.id || '');
    const facilityId = await getFacilityIdForUser(req.authUser!.userId);

    if (!facilityId) {
      return res.status(404).json({ error: 'Facility admin not found' });
    }

    const updated = await prisma.facilityNotification.updateMany({
      where: { id, facilityId },
      data: { isRead: true },
    });

    res.json({ data: updated });
  } catch (error) {
    console.error('POST /api/facility/notifications/:id/read error:', error);
    res.status(500).json({ error: 'Failed to mark facility notification read' });
  }
});

app.post('/api/facility/notifications/mark-all-read', requireRole('FACILITY_ADMIN', 'FACILITY_STAFF'), async (req: AuthedRequest, res) => {
  try {
    const facilityId = await getFacilityIdForUser(req.authUser!.userId);

    if (!facilityId) {
      return res.status(404).json({ error: 'Facility admin not found' });
    }

    await prisma.facilityNotification.updateMany({
      where: { facilityId, isRead: false },
      data: { isRead: true },
    });

    res.json({ ok: true });
  } catch (error) {
    console.error('POST /api/facility/notifications/mark-all-read error:', error);
    res.status(500).json({ error: 'Failed to mark facility notifications read' });
  }
});




const sendApplicantMessageSchema = z.object({
  subject: z.string().min(1).max(160),
  message: z.string().min(1).max(5000),
});

async function sendMessageToProfessional(params: {
  professionalId: string;
  subject: string;
  message: string;
  actorUserId: string;
  actorRole: 'INTERNAL_ADMIN' | 'FACILITY_ADMIN';
  auditEntityType: string;
  auditEntityId?: string | null;
}) {
  const professional = await prisma.professionalProfile.findUnique({
    where: { id: params.professionalId },
    include: { user: true },
  });

  if (!professional) {
    throw new Error('PROFESSIONAL_NOT_FOUND');
  }

  const workerEmail = professional.user.email;
  const workerName =
    `${professional.user.firstName || ''} ${professional.user.lastName || ''}`.trim() ||
    workerEmail ||
    'Professional';

  await createWorkerNotification({
    professionalId: professional.id,
    type: 'GENERAL',
    title: params.subject,
    message: params.message,
  });

  if (workerEmail) {
    await sendEmail({
      to: workerEmail,
      subject: params.subject,
      html: `
        <h2>${params.subject}</h2>
        <p>Hello ${workerName},</p>
        <p>${params.message.replace(/\n/g, '<br />')}</p>
        <p>Thank you,<br />Wezen Staffing</p>
      `,
      text: [
        `Hello ${workerName},`,
        '',
        params.message,
        '',
        'Thank you,',
        'Wezen Staffing',
      ].join('\n'),
    });
  }

  await createAdminAuditLog({
    actorUserId: params.actorUserId,
    action: params.actorRole === 'INTERNAL_ADMIN' ? 'ADMIN_MESSAGE_SENT' : 'FACILITY_MESSAGE_SENT',
    entityType: params.auditEntityType,
    entityId: params.auditEntityId || professional.id,
    summary: `${params.actorRole} sent message to ${workerEmail}`,
    detailsJson: {
      professionalId: professional.id,
      workerEmail,
      subject: params.subject,
      message: params.message,
    },
  });

  return { ok: true, professionalId: professional.id, email: workerEmail };
}

app.post('/api/admin/workers/:professionalId/message', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  const parsed = sendApplicantMessageSchema.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  try {
    const professionalId = String(req.params.professionalId || '');

    const result = await sendMessageToProfessional({
      professionalId,
      subject: parsed.data.subject,
      message: parsed.data.message,
      actorUserId: req.authUser!.userId,
      actorRole: 'INTERNAL_ADMIN',
      auditEntityType: 'ProfessionalProfile',
      auditEntityId: professionalId,
    });

    return res.json({ data: result });
  } catch (error) {
    if (error instanceof Error && error.message === 'PROFESSIONAL_NOT_FOUND') {
      return res.status(404).json({ error: 'Worker not found' });
    }

    console.error('POST /api/admin/workers/:professionalId/message error:', error);
    return res.status(500).json({ error: 'Failed to send message' });
  }
});

app.post('/api/facility/applicants/:requestId/message', requireRole('FACILITY_ADMIN', 'FACILITY_STAFF'), async (req: AuthedRequest, res) => {
  const parsed = sendApplicantMessageSchema.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  try {
    const requestId = String(req.params.requestId || '');
    const facilityId = await getFacilityIdForUser(req.authUser!.userId);

    if (!facilityId) {
      return res.status(404).json({ error: 'Facility admin not found' });
    }

    const requestRecord = await prisma.shiftRequest.findUnique({
      where: { id: requestId },
      include: {
        shift: { select: { facilityId: true } },
      },
    });

    if (!requestRecord) {
      return res.status(404).json({ error: 'Applicant request not found' });
    }

    if (requestRecord.shift.facilityId !== facilityId) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const result = await sendMessageToProfessional({
      professionalId: requestRecord.professionalId,
      subject: parsed.data.subject,
      message: parsed.data.message,
      actorUserId: req.authUser!.userId,
      actorRole: 'FACILITY_ADMIN',
      auditEntityType: 'ShiftRequest',
      auditEntityId: requestId,
    });

    return res.json({ data: result });
  } catch (error) {
    if (error instanceof Error && error.message === 'PROFESSIONAL_NOT_FOUND') {
      return res.status(404).json({ error: 'Worker not found' });
    }

    console.error('POST /api/facility/applicants/:requestId/message error:', error);
    return res.status(500).json({ error: 'Failed to send message' });
  }
});

app.get('/api/admin/dashboard', requireRole('INTERNAL_ADMIN'), async (_req: AuthedRequest, res) => {
  try {
    const now = new Date();

    const [
      totalWorkers,
      pendingWorkers,
      approvedWorkers,
      pendingDocuments,
      expiredDocuments,
      openShifts,
      pendingShiftRequests,
      cancellationRequests,
      unreadAdminNotifications,
      auditLogsToday,
    ] = await Promise.all([
      prisma.professionalProfile.count(),
      prisma.professionalProfile.count({ where: { approvedByWezen: false } }),
      prisma.professionalProfile.count({ where: { approvedByWezen: true } }),
      prisma.professionalDocument.count({ where: { status: 'PENDING' } }),
      prisma.professionalDocument.count({
        where: {
          OR: [
            { status: 'EXPIRED' },
            { expiresAt: { lt: now } },
          ],
        },
      }),
      prisma.shift.count({ where: { status: 'OPEN' } }),
      prisma.shiftRequest.count({ where: { status: { in: ['REQUESTED', 'UNDER_REVIEW'] } } }),
      prisma.shiftRequest.count({ where: { status: 'CANCELLATION_REQUESTED' } }),
      prisma.adminNotification.count({ where: { isRead: false } }),
      prisma.adminAuditLog.count({
        where: {
          createdAt: {
            gte: new Date(now.getFullYear(), now.getMonth(), now.getDate()),
          },
        },
      }),
    ]);

    return res.json({
      data: {
        totalWorkers,
        pendingWorkers,
        approvedWorkers,
        pendingDocuments,
        expiredDocuments,
        openShifts,
        pendingShiftRequests,
        cancellationRequests,
        unreadAdminNotifications,
        auditLogsToday,
      },
    });
  } catch (error) {
    console.error('GET /api/admin/dashboard error:', error);
    return res.status(500).json({ error: 'Failed to fetch admin dashboard' });
  }
});

app.get('/api/admin/audit-logs', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const limitRaw = Number(req.query.limit || 100);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 250) : 100;

    const logs = await prisma.adminAuditLog.findMany({
      orderBy: [{ createdAt: 'desc' }],
      take: limit,
    });

    return res.json({
      data: logs.map((log) => ({
        id: log.id,
        actorUserId: log.actorUserId,
        actorEmail: log.actorEmail,
        action: log.action,
        entityType: log.entityType,
        entityId: log.entityId,
        summary: log.summary,
        detailsJson: log.detailsJson,
        createdAt: log.createdAt,
      })),
    });
  } catch (error) {
    console.error('GET /api/admin/audit-logs error:', error);
    return res.status(500).json({ error: 'Failed to fetch audit logs' });
  }
});

app.get('/api/admin/notifications', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const userId = req.authUser!.userId;

    const notifications = await prisma.adminNotification.findMany({
      where: { userId },
      orderBy: [{ createdAt: 'desc' }],
      take: 100,
    });

    res.json({ data: notifications });
  } catch (error) {
    console.error('GET /api/admin/notifications error:', error);
    res.status(500).json({ error: 'Failed to fetch admin notifications' });
  }
});

app.get('/api/admin/notifications/unread-count', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const userId = req.authUser!.userId;

    const count = await prisma.adminNotification.count({
      where: { userId, isRead: false },
    });

    res.json({ data: { unreadCount: count, count } });
  } catch (error) {
    console.error('GET /api/admin/notifications/unread-count error:', error);
    res.status(500).json({ error: 'Failed to fetch admin unread count' });
  }
});

app.post('/api/admin/notifications/:id/read', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const id = String(req.params.id || '');
    const userId = req.authUser!.userId;

    const updated = await prisma.adminNotification.updateMany({
      where: { id, userId },
      data: { isRead: true },
    });

    res.json({ data: updated });
  } catch (error) {
    console.error('POST /api/admin/notifications/:id/read error:', error);
    res.status(500).json({ error: 'Failed to mark admin notification read' });
  }
});

app.post('/api/admin/notifications/mark-all-read', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const userId = req.authUser!.userId;

    await prisma.adminNotification.updateMany({
      where: { userId, isRead: false },
      data: { isRead: true },
    });

    res.json({ ok: true });
  } catch (error) {
    console.error('POST /api/admin/notifications/mark-all-read error:', error);
    res.status(500).json({ error: 'Failed to mark admin notifications read' });
  }
});


app.get('/api/admin/facilities', requireRole('INTERNAL_ADMIN'), async (_req: AuthedRequest, res) => {
  try {
    const facilities = await prisma.facility.findMany({
      orderBy: [{ name: 'asc' }],
      select: {
        id: true,
        name: true,
        facilityType: true,
        city: true,
        state: true,
        zipCode: true,
        isActive: true,
        contactEmail: true,
      },
    });

    res.json({ data: facilities });
  } catch (error) {
    console.error('GET /api/admin/facilities error:', error);
    res.status(500).json({ error: 'Failed to fetch facilities' });
  }
});

app.delete('/api/admin/facilities/:facilityId', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    if (!(await requireDefaultInternalAdmin(req, res))) return;
    const facilityId = String(req.params.facilityId || '');

    if (!facilityId) {
      return res.status(400).json({ error: 'facilityId is required' });
    }

    const facility = await prisma.facility.findUnique({
      where: { id: facilityId },
      select: { id: true, name: true },
    });

    if (!facility) {
      return res.status(404).json({ error: 'Facility not found' });
    }

    const adminUsers = await prisma.facilityAdmin.findMany({
      where: { facilityId },
      select: { userId: true },
    });

    const shifts = await prisma.shift.findMany({
      where: { facilityId },
      select: { id: true },
    });

    const shiftIds = shifts.map((shift) => shift.id);
    const adminUserIds = adminUsers.map((admin) => admin.userId);

    await prisma.$transaction(async (tx) => {
      if (shiftIds.length > 0) {
        await tx.shiftRequest.deleteMany({
          where: { shiftId: { in: shiftIds } },
        });
      }

      await tx.facilityDnr.deleteMany({
        where: { facilityId },
      });

      await tx.facilityRequirement.deleteMany({
        where: { facilityId },
      });

      await tx.facilityInvite.deleteMany({
        where: { facilityId },
      });

      await tx.shift.deleteMany({
        where: { facilityId },
      });

      await tx.facilityAdmin.deleteMany({
        where: { facilityId },
      });

      if (adminUserIds.length > 0) {
        await tx.user.deleteMany({
          where: { id: { in: adminUserIds } },
        });
      }

      await tx.facility.delete({
        where: { id: facilityId },
      });
    });

    return res.json({
      ok: true,
      deletedFacilityId: facility.id,
      deletedFacilityName: facility.name,
    });
  } catch (error) {
    console.error('DELETE /api/admin/facilities/:facilityId error:', error);
    return res.status(500).json({ error: 'Failed to delete facility' });
  }
});

app.post('/api/admin/facility-invites', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const { facilityId, email, expiresAt } = req.body || {};

    if (!facilityId) {
      return res.status(400).json({ error: 'facilityId is required' });
    }

    const facility = await prisma.facility.findUnique({
      where: { id: String(facilityId) },
      select: {
        id: true,
        name: true,
      },
    });

    if (!facility) {
      return res.status(404).json({ error: 'Facility not found' });
    }

    const invite = await prisma.facilityInvite.create({
      data: {
        facilityId: facility.id,
        inviteCode: generateInviteCode(),
        email: email ? String(email).toLowerCase() : null,
        expiresAt: expiresAt ? new Date(String(expiresAt)) : null,
      },
    });

    const activationLink = `https://wezenstaffing.com/signup/facility?invite=${invite.inviteCode}`;

if (invite.email) {
  try {
    await sendEmail({
      to: invite.email,
      subject: `Wezen Staffing facility activation invite: ${facility.name}`,
      html: `
        <h2>Facility activation invite</h2>
        <p>You have been invited to activate your facility admin account for <strong>${facility.name}</strong>.</p>
        <p><strong>Invite Code:</strong> ${invite.inviteCode}</p>
        <p><a href="${activationLink}">Activate Facility Account</a></p>
        ${
          invite.expiresAt
            ? `<p><strong>Expires:</strong> ${invite.expiresAt.toLocaleString()}</p>`
            : '<p>This invite does not currently have an expiration date.</p>'
        }
      `,
      text: [
        `Facility activation invite for ${facility.name}`,
        `Invite Code: ${invite.inviteCode}`,
        `Activation Link: ${activationLink}`,
        invite.expiresAt ? `Expires: ${invite.expiresAt.toLocaleString()}` : 'No expiration date',
      ].join('\n'),
    });

    console.log('Facility invite email sent:', {
      facilityId: facility.id,
      inviteId: invite.id,
      to: invite.email,
    });
  } catch (emailError) {
    console.error('Facility invite email failed:', {
      facilityId: facility.id,
      inviteId: invite.id,
      to: invite.email,
      error: emailError,
    });
  }
}

    res.status(201).json({
      data: {
        id: invite.id,
        facilityId: invite.facilityId,
        facilityName: facility.name,
        inviteCode: invite.inviteCode,
        email: invite.email,
        isUsed: invite.isUsed,
        expiresAt: invite.expiresAt,
        createdAt: invite.createdAt,
      },
    });
  } catch (error) {
    console.error('POST /api/admin/facility-invites error:', error);
    res.status(500).json({ error: 'Failed to create facility invite' });
  }
});

app.post('/api/admin/facilities', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  const parsed = createFacilitySchema.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  try {
    const facility = await prisma.facility.create({
      data: {
        name: parsed.data.name,
        facilityType: parsed.data.facilityType,
        city: parsed.data.city,
        state: parsed.data.state,
        zipCode: parsed.data.zipCode,
        defaultCnaRateCents: parsed.data.defaultCnaRateCents,
        defaultLvnRateCents: parsed.data.defaultLvnRateCents,
        defaultRnRateCents: parsed.data.defaultRnRateCents,
        allowRateOverride: parsed.data.allowRateOverride ?? false,    
     },
      select: {
        id: true,
        name: true,
        facilityType: true,
        city: true,
        state: true,
        zipCode: true,
        defaultCnaRateCents: true,
	defaultLvnRateCents: true,
	defaultRnRateCents: true,
	allowRateOverride: true,
      },
    });

    res.status(201).json({ data: facility });
  } catch (error) {
    console.error('POST /api/admin/facilities error:', error);
    res.status(500).json({ error: 'Failed to create facility' });
  }
});

app.post('/api/admin/facilities/:facilityId/deactivate', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    if (!(await requireDefaultInternalAdmin(req, res))) return;
    const facilityId = String(req.params.facilityId || '');

    if (!facilityId) {
      return res.status(400).json({ error: 'facilityId is required' });
    }

    const result = await prisma.$transaction(async (tx) => {
      const facility = await tx.facility.update({
        where: { id: facilityId },
        data: { isActive: false },
        select: {
          id: true,
          name: true,
          isActive: true,
        },
      });

      await tx.shift.updateMany({
        where: {
          facilityId,
          status: ShiftStatus.OPEN,
        },
        data: {
          status: ShiftStatus.CANCELLED,
          adminOverrideReason: 'Facility deactivated by internal admin',
          adminOverrideByUserId: req.authUser!.userId,
          adminOverrideAt: new Date(),
        },
      });

      return facility;
    });

    res.json({ data: result });
  } catch (error) {
    console.error('POST /api/admin/facilities/:facilityId/deactivate error:', error);
    res.status(500).json({ error: 'Failed to deactivate facility' });
  }
});

app.post('/api/admin/facilities/:facilityId/reactivate', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const facilityId = String(req.params.facilityId || '');

    if (!facilityId) {
      return res.status(400).json({ error: 'facilityId is required' });
    }

    const facility = await prisma.facility.update({
      where: { id: facilityId },
      data: { isActive: true },
      select: {
        id: true,
        name: true,
        isActive: true,
      },
    });

    res.json({ data: facility });
  } catch (error) {
    console.error('POST /api/admin/facilities/:facilityId/reactivate error:', error);
    res.status(500).json({ error: 'Failed to reactivate facility' });
  }
});

app.get('/api/admin/facilities/:facilityId', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const facilityId = String(req.params.facilityId || '');

    if (!facilityId) {
      return res.status(400).json({ error: 'facilityId is required' });
    }

    const facility = await prisma.facility.findUnique({
      where: { id: facilityId },
      select: {
        id: true,
        name: true,
        facilityType: true,
        city: true,
        state: true,
        zipCode: true,
        isActive: true,
        defaultCnaRateCents: true,
        defaultLvnRateCents: true,
        defaultRnRateCents: true,
        allowRateOverride: true,
        defaultAmStartTimeLabel: true,
        defaultAmEndTimeLabel: true,
        defaultPmStartTimeLabel: true,
        defaultPmEndTimeLabel: true,
        defaultNocStartTimeLabel: true,
        defaultNocEndTimeLabel: true,
      },
    });

    if (!facility) {
      return res.status(404).json({ error: 'Facility not found' });
    }

    res.json({ data: facility });
  } catch (error) {
    console.error('GET /api/admin/facilities/:facilityId error:', error);
    res.status(500).json({ error: 'Failed to fetch facility detail' });
  }
});


app.get('/api/admin/facilities/:facilityId/calendar', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const facilityId = String(req.params.facilityId || '');
    const month = Number(req.query.month || 0);
    const year = Number(req.query.year || 0);

    if (!facilityId) {
      return res.status(400).json({ error: 'facilityId is required' });
    }

    if (!month || !year) {
      return res.status(400).json({ error: 'month and year are required' });
    }

    const startDate = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0));
    const endDate = new Date(Date.UTC(year, month, 1, 0, 0, 0));

    const facility = await prisma.facility.findUnique({
      where: { id: facilityId },
      select: {
        id: true,
        name: true,
      },
    });

    if (!facility) {
      return res.status(404).json({ error: 'Facility not found' });
    }

    const shifts = await prisma.shift.findMany({
      where: {
        facilityId,
        date: {
          gte: startDate,
          lt: endDate,
        },
      },
      include: {
        requests: {
          include: {
            professional: {
              include: {
                user: true,
              },
            },
          },
        },
      },
      orderBy: [
        { date: 'asc' },
        { shiftType: 'asc' },
      ],
    });

    const grouped = shifts.reduce((acc: any[], shift) => {
      const dateKey = shift.date.toISOString().slice(0, 10);

      let existing = acc.find((d) => d.date === dateKey);

      if (!existing) {
        existing = {
          date: dateKey,
          shifts: [],
        };

        acc.push(existing);
      }

      existing.shifts.push({
        id: shift.id,
        role: shift.role,
        shiftType: shift.shiftType,
        status: shift.status,

        approvedWorkers: shift.requests
          .filter((r) => r.status === 'APPROVED')
          .map((r) => ({
            professionalId: r.professional.id,
            firstName: r.professional.user.firstName,
            lastName: r.professional.user.lastName,
          })),

        pendingWorkers: shift.requests
          .filter((r) =>
            ['REQUESTED', 'UNDER_REVIEW'].includes(r.status)
          )
          .map((r) => ({
            professionalId: r.professional.id,
            firstName: r.professional.user.firstName,
            lastName: r.professional.user.lastName,
          })),

        approvedCount: shift.requests.filter(
          (r) => r.status === 'APPROVED'
        ).length,

        pendingCount: shift.requests.filter(
          (r) =>
            ['REQUESTED', 'UNDER_REVIEW'].includes(r.status)
        ).length,
      });
    return acc;
    }, []);

    return res.json({
      data: {
        facility,
        calendar: grouped,
      },
    });
  } catch (error) {
    console.error('GET /api/admin/facilities/:facilityId/calendar error:', error);
    return res.status(500).json({ error: 'Failed to fetch facility calendar' });
  }
});


app.put('/api/admin/facilities/:facilityId', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const facilityId = String(req.params.facilityId || '');
    const {
      name,
      facilityType,
      city,
      state,
      zipCode,
      defaultCnaRateCents,
      defaultLvnRateCents,
      defaultRnRateCents,
      allowRateOverride,
    } = req.body || {};

    if (!facilityId) {
      return res.status(400).json({ error: 'facilityId is required' });
    }

    const updated = await prisma.facility.update({
      where: { id: facilityId },
      data: {
        name: String(name || '').trim(),
        facilityType: String(facilityType || '').trim(),
        city: String(city || '').trim(),
        state: String(state || '').trim(),
        zipCode: String(zipCode || '').trim(),
        defaultCnaRateCents:
          defaultCnaRateCents === null || defaultCnaRateCents === undefined
            ? null
            : Number(defaultCnaRateCents),
        defaultLvnRateCents:
          defaultLvnRateCents === null || defaultLvnRateCents === undefined
            ? null
            : Number(defaultLvnRateCents),
        defaultRnRateCents:
          defaultRnRateCents === null || defaultRnRateCents === undefined
            ? null
            : Number(defaultRnRateCents),
        allowRateOverride: Boolean(allowRateOverride),
      },
      select: {
        id: true,
        name: true,
        facilityType: true,
        city: true,
        state: true,
        zipCode: true,
        isActive: true,
        defaultCnaRateCents: true,
        defaultLvnRateCents: true,
        defaultRnRateCents: true,
        allowRateOverride: true,
      },
    });

    res.json({ data: updated });
  } catch (error) {
    console.error('PUT /api/admin/facilities/:facilityId error:', error);
    res.status(500).json({ error: 'Failed to update facility' });
  }
});

app.post('/api/admin/shifts/:shiftId/cancel', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  const parsed = adminShiftOverrideSchema.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  try {
    const shiftId = String(req.params.shiftId || '');
    const adminUserId = req.authUser!.userId;

    if (!shiftId) {
      return res.status(400).json({ error: 'shiftId is required' });
    }

    const shift = await prisma.shift.update({
      where: { id: shiftId },
      data: {
        status: 'CANCELLED',
        adminOverrideReason: parsed.data.reason,
        adminOverrideByUserId: adminUserId,
        adminOverrideAt: new Date(),
      },
      include: {
        facility: true,
      },
    });

    const approvedRequests = await prisma.shiftRequest.findMany({
      where: {
        shiftId,
        status: {
          in: ['REQUESTED', 'UNDER_REVIEW', 'APPROVED', 'CANCELLATION_REQUESTED'],
        },
      },
      select: {
        professionalId: true,
        professional: {
          select: {
            user: {
              select: {
                email: true,
                firstName: true,
                lastName: true,
              },
            },
          },
        },
      },
    });

    await Promise.all(
      approvedRequests.map(async (request) => {
        await createWorkerNotification({
          professionalId: request.professionalId,
          type: 'GENERAL',
          title: 'Shift cancelled',
          message: 'Wezen Staffing cancelled one of your approved shifts. Please check your schedule.',
        });

        const workerEmail = request.professional?.user?.email;
        if (workerEmail) {
          await sendEmail({
            to: workerEmail,
            subject: 'Shift cancelled by Wezen Staffing',
            html: '<h2>Shift cancelled</h2><p>Wezen Staffing cancelled one of your shifts. Please check your schedule.</p>',
            text: 'Shift cancelled\nWezen Staffing cancelled one of your shifts. Please check your schedule.',
          });
        }
      })
    );

    await prisma.shiftRequest.updateMany({
      where: {
        shiftId,
        status: {
          in: ['REQUESTED', 'UNDER_REVIEW', 'APPROVED', 'CANCELLATION_REQUESTED'],
        },
      },
      data: {
        status: 'CANCELLED',
        reviewedAt: new Date(),
        reviewNotes: 'Shift cancelled by internal admin.',
      },
    });

    res.json({
      data: {
        id: shift.id,
        status: shift.status,
        facilityId: shift.facilityId,
        facilityName: shift.facility.name,
        date: shift.date,
        shiftType: shift.shiftType,
        adminOverrideReason: shift.adminOverrideReason,
        adminOverrideAt: shift.adminOverrideAt,
      },
    });
  } catch (error) {
    console.error('POST /api/admin/shifts/:shiftId/cancel error:', error);
    res.status(500).json({ error: 'Failed to cancel shift' });
  }
});

app.post(
  '/api/admin/shift-requests/:id/cancel',
  requireRole('INTERNAL_ADMIN'),
  async (req: AuthedRequest, res) => {
    try {
      const id = String(req.params.id || '');

      if (!id) {
        return res.status(400).json({ error: 'Request id is required' });
      }

      const existing = await prisma.shiftRequest.findUnique({
        where: { id },
        include: {
          shift: {
            include: {
              facility: true,
            },
          },
        },
      });

      if (!existing) {
        return res.status(404).json({ error: 'Shift request not found' });
      }

      const updated = await prisma.shiftRequest.update({
        where: { id },
        data: {
          status: 'CANCELLED',
          reviewedAt: new Date(),
          reviewNotes: 'Cancelled by internal admin',
        },
      });

      await createWorkerNotification({
        professionalId: updated.professionalId,
        type: 'GENERAL',
        title: 'Shift request cancelled',
        message:
          'Your shift request was cancelled by Wezen Staffing. Please contact support if needed.',
      });

      res.json({
        data: {
          id: updated.id,
          status: updated.status,
          professionalId: updated.professionalId,
          shiftId: updated.shiftId,
          facilityName: existing.shift.facility.name,
          reviewedAt: updated.reviewedAt,
          reviewNotes: updated.reviewNotes,
        },
      });
    } catch (error) {
      console.error('POST /api/admin/shift-requests/:id/cancel error:', error);
      res.status(500).json({ error: 'Failed to cancel shift request' });
    }
  }
);

app.delete('/api/admin/shifts/:shiftId', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    if (!(await requireDefaultInternalAdmin(req, res))) return;
    const shiftId = String(req.params.shiftId || '');

    if (!shiftId) {
      return res.status(400).json({ error: 'shiftId is required' });
    }

    const existingShift = await prisma.shift.findUnique({
      where: { id: shiftId },
      include: {
        facility: true,
      },
    });

    if (!existingShift) {
      return res.status(404).json({ error: 'Shift not found' });
    }

    await prisma.shift.delete({
      where: { id: shiftId },
    });

    res.json({
      data: {
        id: existingShift.id,
        facilityId: existingShift.facilityId,
        facilityName: existingShift.facility.name,
        role: existingShift.role,
        shiftType: existingShift.shiftType,
        date: existingShift.date,
        status: 'DELETED',
      },
    });
  } catch (error) {
    console.error('DELETE /api/admin/shifts/:shiftId error:', error);
    res.status(500).json({ error: 'Failed to delete shift' });
  }
});

const DEFAULT_SCHEDULING_WORKBOOK_URL = 'https://wezenstaffing-my.sharepoint.com/:x:/r/personal/lexya_wezenstaffing_com1/_layouts/15/Doc.aspx?sourcedoc=%7BAC6EA2EF-24FE-4833-A381-4974C3FE099E%7D&file=Wezen%20Staff%20Schedules.xlsx&action=default&mobileredirect=true&DefaultItemOpen=1';

function normalizedPersonName(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function normalizedFacilityName(value: string) {
  return value.toLowerCase().replace(/\b(healthcare|health care|center|facility|the)\b/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

async function performSchedulingWorkbookRefresh(actorUserId: string) {
  const configuredPath = process.env.SCHEDULING_WORKBOOK_PATH?.trim();
  const configuredUrl = process.env.SCHEDULING_WORKBOOK_URL?.trim();
  let buffer: Buffer;
  if (configuredPath) {
    buffer = await downloadOneDriveFileByPath(configuredPath, process.env.SCHEDULING_ONEDRIVE_USER?.trim());
  } else {
    try {
      buffer = await downloadSharedOneDriveFileBuffer(configuredUrl || DEFAULT_SCHEDULING_WORKBOOK_URL);
    } catch (sharedLinkError) {
      const scheduleUser = process.env.SCHEDULING_ONEDRIVE_USER?.trim() || 'lexya@wezenstaffing.com';
      try {
        buffer = await downloadOneDriveFileByPath('Wezen Staff Schedules.xlsx', scheduleUser);
      } catch {
        throw sharedLinkError;
      }
    }
  }
  const parsed = await parseScheduleWorkbookOffThread(buffer);
  if (!parsed.rows.length) throw new Error('The workbook was read, but no scheduling availability rows were found.');

  const [facilities, professionals] = await Promise.all([
    prisma.facility.findMany({ where: { isActive: true }, select: { id: true, name: true } }),
    prisma.professionalProfile.findMany({
      include: { user: { select: { firstName: true, lastName: true } } },
    }),
  ]);
  const professionalByName = new Map(
    professionals.map((professional) => [
      normalizedPersonName(`${professional.user.firstName || ''} ${professional.user.lastName || ''}`),
      professional.id,
    ])
  );
  const facilityForHint = (hint: string) => {
    const normalizedHint = normalizedFacilityName(hint);
    return facilities.find((facility) => {
      const name = normalizedFacilityName(facility.name);
      return name === normalizedHint || name.startsWith(normalizedHint) || normalizedHint.startsWith(name);
    })?.id || null;
  };

  const imported = await prisma.schedulingImport.create({
    data: {
      workbookName: configuredPath?.split('/').pop() || 'Wezen Staff Schedules.xlsx',
      sourceUser: process.env.MS_ONEDRIVE_USER || null,
      status: 'COMPLETE',
      sheetNames: parsed.sheetNames,
      rowCount: parsed.rows.length,
      warningCount: parsed.warnings.length,
      warningsJson: parsed.warnings,
      importedById: actorUserId,
    },
  });

  for (let offset = 0; offset < parsed.rows.length; offset += 1000) {
    await prisma.schedulingAvailability.createMany({
      data: parsed.rows.slice(offset, offset + 1000).map((row) => ({
        importId: imported.id,
        facilityId: facilityForHint(row.facilityHint),
        sheetName: row.sheetName,
        candidateName: row.candidateName,
        clinicianRole: row.clinicianRole,
        shiftType: row.shiftType,
        shiftTimeLabel: row.shiftTimeLabel,
        date: row.date,
        status: row.status,
        rawValue: row.rawValue,
        fillColor: row.fillColor,
        note: row.note,
        sourceCell: row.sourceCell,
        sourceRow: row.sourceRow,
        sourceColumn: row.sourceColumn,
        professionalId: professionalByName.get(normalizedPersonName(row.candidateName)) || null,
      })),
    });
  }

  await prisma.schedulingImport.deleteMany({ where: { id: { not: imported.id } } });
  await createAdminAuditLog({
    actorUserId,
    action: 'SCHEDULING_WORKBOOK_REFRESHED',
    entityType: 'SchedulingImport',
    entityId: imported.id,
    summary: `Refreshed ${parsed.sheetNames.length} schedule sheet(s) with ${parsed.rows.length} availability cells.`,
    detailsJson: { sheetNames: parsed.sheetNames, warningCount: parsed.warnings.length },
  });
  return imported;
}

let schedulingRefreshPromise: ReturnType<typeof performSchedulingWorkbookRefresh> | null = null;

async function refreshSchedulingWorkbook(actorUserId: string) {
  if (schedulingRefreshPromise) return schedulingRefreshPromise;
  schedulingRefreshPromise = performSchedulingWorkbookRefresh(actorUserId).finally(() => {
    schedulingRefreshPromise = null;
  });
  return schedulingRefreshPromise;
}

async function getRecentSchedulingImport(actorUserId: string) {
  const cacheMinutes = Math.max(1, Number(process.env.SCHEDULING_CACHE_MINUTES || 10));
  const recentAfter = new Date(Date.now() - cacheMinutes * 60_000);
  const recent = await prisma.schedulingImport.findFirst({
    where: { status: 'COMPLETE', importedAt: { gte: recentAfter } },
    orderBy: { importedAt: 'desc' },
  });
  return recent || refreshSchedulingWorkbook(actorUserId);
}

app.post('/api/admin/scheduling/refresh', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const imported = await refreshSchedulingWorkbook(req.authUser!.userId);
    res.json({ data: imported });
  } catch (error: any) {
    console.error('POST /api/admin/scheduling/refresh error:', error?.response?.data || error);
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to refresh the scheduling workbook' });
  }
});

app.get('/api/admin/scheduling/status', requireRole('INTERNAL_ADMIN'), async (_req: AuthedRequest, res) => {
  const latestImport = await prisma.schedulingImport.findFirst({ orderBy: { importedAt: 'desc' } });
  res.json({ data: { latestImport } });
});

const schedulingProposalSchema = z.object({
  shiftId: z.string().min(1),
  requestText: z.string().trim().max(1000).optional(),
});

const facilityCoverageRequestSchema = z.object({
  message: z.string().trim().min(3).max(500),
});

function californiaDate(offsetDays = 0) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date());
  const part = (type: string) => parts.find((item) => item.type === type)?.value || '';
  const date = new Date(`${part('year')}-${part('month')}-${part('day')}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date;
}

function interpretCoverageRequest(message: string) {
  const text = message.toLowerCase();
  const shiftType = /\bnoc\b|\bnight\b/.test(text) ? ShiftType.NOC : /\bpm\b|\bevening\b/.test(text) ? ShiftType.PM : /\bam\b|\bmorning\b/.test(text) ? ShiftType.AM : null;
  const role = /\brn\b|registered nurse/.test(text) ? ClinicianRole.RN : /\blvn\b|licensed vocational|\bnurse\b/.test(text) ? ClinicianRole.LVN : ClinicianRole.CNA;
  const numberWord: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6 };
  const numericMatch = text.match(/\b([1-9]\d?)\b/);
  const wordMatch = Object.keys(numberWord).find((word) => new RegExp(`\\b${word}\\b`).test(text));
  const workersNeeded = Math.min(20, numericMatch ? Number(numericMatch[1]) : wordMatch ? numberWord[wordMatch] : 1);
  const dateReference = /\btomorrow\b/.test(text) ? 'tomorrow' : /\btoday\b/.test(text) ? 'today' : null;
  const date = dateReference ? californiaDate(dateReference === 'tomorrow' ? 1 : 0) : null;
  return { shiftType, role, workersNeeded, date, dateReference };
}

async function finishFacilityCoverageSearch(proposalId: string, actorUserId: string, forceRefresh = false) {
  try {
    const proposal = await prisma.schedulingProposal.findUnique({ where: { id: proposalId }, include: { facility: true } });
    if (!proposal) return;
    const latestImport = forceRefresh ? await refreshSchedulingWorkbook(actorUserId) : await getRecentSchedulingImport(actorUserId);
    const dayStart = new Date(proposal.shiftDate); dayStart.setUTCHours(0, 0, 0, 0);
    const dayEnd = new Date(dayStart); dayEnd.setUTCDate(dayEnd.getUTCDate() + 1);
    const isTestFacility = normalizedFacilityName(proposal.facility.name).startsWith('test');
    const rows = await prisma.schedulingAvailability.findMany({
      where: {
        importId: latestImport.id, date: { gte: dayStart, lt: dayEnd }, shiftType: proposal.shiftType,
        ...(isTestFacility ? { sheetName: { startsWith: 'SKY', mode: 'insensitive' as const } } : { facilityId: proposal.facilityId }),
      },
      orderBy: [{ candidateName: 'asc' }],
    });
    const candidates = rows
      .filter((row) => ['AVAILABLE', 'UNKNOWN', 'REPLACEMENT_REQUIRED'].includes(row.status))
      .map((row) => ({
        name: row.candidateName, availability: row.status, source: `${row.sheetName}!${row.sourceCell}`,
        note: row.note, requiresConfirmation: row.status !== 'AVAILABLE', professionalId: row.professionalId,
        facilityMatchFallback: isTestFacility,
      }))
      .sort((a, b) => (a.availability === 'AVAILABLE' ? -1 : 1) - (b.availability === 'AVAILABLE' ? -1 : 1));
    const dateLabel = dayStart.toISOString().slice(0, 10);
    const candidateIds = [...new Set(candidates
      .filter((candidate) => candidate.availability === 'AVAILABLE' && candidate.professionalId)
      .map((candidate) => candidate.professionalId!))];
    const registeredProfessionals = candidateIds.length
      ? await prisma.professionalProfile.findMany({
          where: { id: { in: candidateIds }, role: proposal.clinicianRole, approvedByWezen: true, user: { isActive: true } },
          include: { user: true },
        })
      : [];
    const registeredById = new Map(registeredProfessionals.map((professional) => [professional.id, professional]));
    const outreachLimit = Math.min(10, Math.max(proposal.workersNeeded, proposal.workersNeeded * 2));
    const registeredSuggestions = candidateIds
      .map((id) => registeredById.get(id))
      .filter((professional): professional is NonNullable<typeof professional> => Boolean(professional))
      .slice(0, outreachLimit);
    if (registeredSuggestions.length) {
      await prisma.$transaction([
        prisma.schedulingProposal.update({ where: { id: proposal.id }, data: { status: 'WAITING_WORKER', candidateData: candidates, sourceImportId: latestImport.id } }),
        prisma.coverageCandidateCheck.createMany({
          data: registeredSuggestions.map((professional) => {
            const suggested = candidates.find((candidate) => candidate.professionalId === professional.id)!;
            return { proposalId: proposal.id, professionalId: professional.id, candidateName: suggested.name, sourceCell: suggested.source };
          }),
          skipDuplicates: true,
        }),
      ]);
      await Promise.all(registeredSuggestions.map((professional) => createWorkerNotification({
        professionalId: professional.id, type: NotificationType.GENERAL, title: 'AI availability check',
        message: `${proposal.facility.name} would like you for a ${proposal.clinicianRole} ${proposal.shiftType} shift on ${dateLabel}. Are you available, and may I confirm you to the facility? Open AI Shift Requests to answer.`,
      })));
      await createAdminAuditLog({ actorUserId, action: 'REGISTERED_CANDIDATE_AVAILABILITY_REQUESTED', entityType: 'SchedulingProposal', entityId: proposal.id, summary: `Asked ${registeredSuggestions.length} registered worker(s) to confirm availability.`, detailsJson: { candidateContacted: true, candidateContactCount: registeredSuggestions.length, facilityNotified: false, shiftAssigned: false } });
      return;
    }
    await prisma.schedulingProposal.update({ where: { id: proposal.id }, data: { status: 'ADMIN_REVIEW', candidateData: candidates, sourceImportId: latestImport.id } });
    const admins = await prisma.user.findMany({ where: { role: UserRole.INTERNAL_ADMIN, isActive: true }, select: { id: true } });
    const top = candidates.slice(0, 8).map((candidate) => `${candidate.name} (${candidate.availability}; ${candidate.source}${candidate.note ? `; note: ${candidate.note}` : ''})`).join(' • ');
    const alertMessage = candidates.length
      ? `${proposal.facility.name} requested ${proposal.workersNeeded} ${proposal.clinicianRole} for ${proposal.shiftType} on ${dateLabel}. Spreadsheet findings: ${top}. Review and confirm before anyone is contacted.`
      : `${proposal.facility.name} requested ${proposal.workersNeeded} ${proposal.clinicianRole} for ${proposal.shiftType} on ${dateLabel}. No available candidates were found in the spreadsheet. Review manually.`;
    await Promise.all(admins.map((admin) => createAdminNotification({ userId: admin.id, type: NotificationType.GENERAL, title: 'Facility coverage request', message: alertMessage })));
    await createAdminAuditLog({ actorUserId, action: 'FACILITY_COVERAGE_SEARCH_COMPLETED', entityType: 'SchedulingProposal', entityId: proposal.id, summary: `Spreadsheet search completed for ${proposal.facility.name}; ${candidates.length} candidate(s) sent to internal admins.`, detailsJson: { candidateCount: candidates.length, outboundCandidateMessages: 0, outboundFacilityMessages: 0 } });
  } catch (error) {
    console.error('finishFacilityCoverageSearch error:', error);
    await prisma.schedulingProposal.update({ where: { id: proposalId }, data: { status: 'SEARCH_FAILED' } }).catch(() => undefined);
    const admins = await prisma.user.findMany({ where: { role: UserRole.INTERNAL_ADMIN, isActive: true }, select: { id: true } }).catch(() => []);
    await Promise.all(admins.map((admin) => createAdminNotification({ userId: admin.id, type: NotificationType.GENERAL, title: 'Coverage search needs attention', message: 'A facility submitted a coverage request, but the spreadsheet search failed. Please review it manually.' })));
  }
}

app.post('/api/facility/coverage-assistant', requireRole('FACILITY_ADMIN', 'FACILITY_STAFF'), async (req: AuthedRequest, res) => {
  try {
    const input = facilityCoverageRequestSchema.parse(req.body);
    const facilityId = await getFacilityIdForUser(req.authUser!.userId);
    if (!facilityId) return res.status(404).json({ error: 'Facility account not found' });
    const interpreted = interpretCoverageRequest(input.message);
    if (!interpreted.shiftType) {
      return res.status(400).json({ error: 'Please include AM, PM, or NOC in the request.' });
    }
    if (!interpreted.date) {
      return res.status(400).json({ error: 'Please include today or tomorrow in the request.' });
    }
    const facility = await prisma.facility.findUnique({
      where: { id: facilityId },
      select: {
        name: true,
        defaultAmStartTimeLabel: true, defaultAmEndTimeLabel: true,
        defaultPmStartTimeLabel: true, defaultPmEndTimeLabel: true,
        defaultNocStartTimeLabel: true, defaultNocEndTimeLabel: true,
      },
    });
    if (!facility) return res.status(404).json({ error: 'Facility account not found' });
    const times = {
      AM: { start: facility.defaultAmStartTimeLabel || '7:00 AM', end: facility.defaultAmEndTimeLabel || '3:30 PM' },
      PM: { start: facility.defaultPmStartTimeLabel || '3:00 PM', end: facility.defaultPmEndTimeLabel || '11:30 PM' },
      NOC: { start: facility.defaultNocStartTimeLabel || '11:00 PM', end: facility.defaultNocEndTimeLabel || '7:30 AM' },
    };
    const proposal = await prisma.schedulingProposal.create({
      data: {
        facilityId, createdById: req.authUser!.userId, status: 'SEARCHING', requestText: input.message,
        shiftDate: interpreted.date, shiftType: interpreted.shiftType, clinicianRole: interpreted.role,
        workersNeeded: interpreted.workersNeeded, candidateData: [],
      },
    });
    await createAdminAuditLog({ actorUserId: req.authUser!.userId, action: 'FACILITY_COVERAGE_REQUESTED', entityType: 'SchedulingProposal', entityId: proposal.id, summary: `Facility requested ${interpreted.workersNeeded} ${interpreted.role} for ${interpreted.shiftType}.`, detailsJson: { originalMessage: input.message } });
    res.status(202).json({
      data: { id: proposal.id, facilityName: facility.name, role: interpreted.role, shiftType: interpreted.shiftType, workersNeeded: interpreted.workersNeeded, date: interpreted.date, shiftTime: times[interpreted.shiftType] },
      message: 'Please wait while I confirm candidates. Wezen Staffing will follow up after internal review.',
    });
    void finishFacilityCoverageSearch(proposal.id, req.authUser!.userId);
  } catch (error) {
    if (error instanceof z.ZodError) return res.status(400).json({ error: 'Please describe the coverage you need.' });
    console.error('POST /api/facility/coverage-assistant error:', error);
    res.status(500).json({ error: 'Unable to submit the coverage request' });
  }
});

app.get('/api/facility/coverage-assistant', requireRole('FACILITY_ADMIN', 'FACILITY_STAFF'), async (req: AuthedRequest, res) => {
  const facilityId = await getFacilityIdForUser(req.authUser!.userId);
  if (!facilityId) return res.status(404).json({ error: 'Facility account not found' });
  const requests = await prisma.schedulingProposal.findMany({
    where: { facilityId, shiftId: null }, select: { id: true, requestText: true, status: true, shiftDate: true, shiftType: true, clinicianRole: true, workersNeeded: true, createdAt: true },
    orderBy: { createdAt: 'desc' }, take: 10,
  });
  res.json({ data: requests });
});

app.get('/api/admin/coverage-requests', requireRole('INTERNAL_ADMIN'), async (_req: AuthedRequest, res) => {
  const requests = await prisma.schedulingProposal.findMany({
    where: { shiftId: null }, include: { facility: true }, orderBy: { createdAt: 'desc' }, take: 50,
  });
  res.json({ data: requests });
});

app.post('/api/admin/coverage-requests/:requestId/retry', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  const requestId = String(req.params.requestId);
  const request = await prisma.schedulingProposal.findUnique({ where: { id: requestId } });
  if (!request || request.shiftId) return res.status(404).json({ error: 'Coverage request not found' });
  await prisma.schedulingProposal.update({ where: { id: request.id }, data: { status: 'SEARCHING', candidateData: [] } });
  res.status(202).json({ message: 'Spreadsheet search restarted. Suggested candidates will appear automatically.' });
  void finishFacilityCoverageSearch(request.id, req.authUser!.userId, true);
});

app.get('/api/worker/coverage-checks', requireRole('PROFESSIONAL'), async (req: AuthedRequest, res) => {
  const professional = await prisma.professionalProfile.findUnique({ where: { userId: req.authUser!.userId } });
  if (!professional) return res.status(404).json({ error: 'Professional profile not found' });
  const checks = await prisma.coverageCandidateCheck.findMany({
    where: { professionalId: professional.id },
    include: { proposal: { include: { facility: true } } }, orderBy: { createdAt: 'desc' }, take: 20,
  });
  res.json({ data: checks.map((check) => ({
    id: check.id, status: check.status, candidateName: check.candidateName, sentAt: check.sentAt,
    facilityName: check.proposal.facility.name, role: check.proposal.clinicianRole,
    shiftType: check.proposal.shiftType, shiftDate: check.proposal.shiftDate,
  })) });
});

const coverageResponseSchema = z.object({ response: z.enum(['YES', 'NO']) });
app.post('/api/worker/coverage-checks/:checkId/respond', requireRole('PROFESSIONAL'), async (req: AuthedRequest, res) => {
  try {
    const input = coverageResponseSchema.parse(req.body);
    const professional = await prisma.professionalProfile.findUnique({ where: { userId: req.authUser!.userId } });
    if (!professional) return res.status(404).json({ error: 'Professional profile not found' });
    const check = await prisma.coverageCandidateCheck.findFirst({
      where: { id: String(req.params.checkId), professionalId: professional.id, status: 'PENDING' },
      include: { proposal: { include: { facility: true } } },
    });
    if (!check) return res.status(404).json({ error: 'Pending availability request not found' });
    if (input.response === 'YES') {
      const progress = await prisma.$transaction(async (tx) => {
        await tx.coverageCandidateCheck.update({ where: { id: check.id }, data: { status: 'ACCEPTED', respondedAt: new Date() } });
        const acceptedCount = await tx.coverageCandidateCheck.count({ where: { proposalId: check.proposalId, status: 'ACCEPTED' } });
        const isFilled = acceptedCount >= check.proposal.workersNeeded;
        await tx.schedulingProposal.update({
          where: { id: check.proposalId },
          data: {
            status: isFilled ? 'APPROVED' : 'WAITING_WORKER',
            reviewNote: check.candidateName,
            ...(isFilled ? { reviewedAt: new Date() } : {}),
          },
        });
        return { acceptedCount, isFilled };
      });
      await createFacilityNotification({
        facilityId: check.proposal.facilityId, type: NotificationType.GENERAL, title: 'Coverage candidate confirmed',
        message: `${check.candidateName} confirmed availability for your ${check.proposal.clinicianRole} ${check.proposal.shiftType} request on ${check.proposal.shiftDate.toISOString().slice(0, 10)}. ${progress.isFilled ? `You now have ${progress.acceptedCount} confirmed candidate${progress.acceptedCount === 1 ? '' : 's'} for ${check.proposal.workersNeeded} requested.` : `${progress.acceptedCount} of ${check.proposal.workersNeeded} requested candidate${check.proposal.workersNeeded === 1 ? '' : 's'} have confirmed so far.`}`,
        pushData: { route: '/app/facility/ai-staffing/index.html' },
      });
      await createAdminAuditLog({ actorUserId: req.authUser!.userId, action: 'REGISTERED_CANDIDATE_CONFIRMED_COVERAGE', entityType: 'SchedulingProposal', entityId: check.proposalId, summary: `${check.candidateName} consented to be confirmed to ${check.proposal.facility.name}.`, detailsJson: { facilityNotified: true, candidateConsented: true, shiftAssigned: false } });
      return res.json({ message: 'Thank you. Your availability was confirmed to the facility; no shift was automatically assigned.' });
    }
    const progress = await prisma.$transaction(async (tx) => {
      await tx.coverageCandidateCheck.update({ where: { id: check.id }, data: { status: 'DECLINED', respondedAt: new Date() } });
      const [acceptedCount, pendingCount] = await Promise.all([
        tx.coverageCandidateCheck.count({ where: { proposalId: check.proposalId, status: 'ACCEPTED' } }),
        tx.coverageCandidateCheck.count({ where: { proposalId: check.proposalId, status: 'PENDING' } }),
      ]);
      const status = acceptedCount >= check.proposal.workersNeeded ? 'APPROVED' : pendingCount > 0 ? 'WAITING_WORKER' : 'ADMIN_REVIEW';
      await tx.schedulingProposal.update({ where: { id: check.proposalId }, data: { status } });
      return { status };
    });
    if (progress.status === 'ADMIN_REVIEW') {
      const admins = await prisma.user.findMany({ where: { role: UserRole.INTERNAL_ADMIN, isActive: true }, select: { id: true } });
      await Promise.all(admins.map((admin) => createAdminNotification({ userId: admin.id, type: NotificationType.GENERAL, title: 'Coverage candidates declined', message: `${check.candidateName} was the final pending candidate for ${check.proposal.facility.name}'s ${check.proposal.shiftType} request. Please review the remaining spreadsheet candidates.` })));
    }
    res.json({ message: 'Thank you. Wezen Staffing will look for another candidate.' });
  } catch (error) {
    if (error instanceof z.ZodError) return res.status(400).json({ error: 'Choose Yes or No.' });
    res.status(500).json({ error: 'Unable to save your response' });
  }
});

const coverageApprovalSchema = z.object({
  candidateName: z.string().trim().min(1).max(200),
  adminNote: z.string().trim().max(500).optional(),
});
app.post('/api/admin/coverage-requests/:requestId/approve', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const input = coverageApprovalSchema.parse(req.body);
    const requestId = String(req.params.requestId);
    const request = await prisma.schedulingProposal.findUnique({ where: { id: requestId }, include: { facility: true } });
    if (!request) return res.status(404).json({ error: 'Coverage request not found' });
    if (request.status !== 'ADMIN_REVIEW') return res.status(400).json({ error: 'This request is not ready for approval.' });
    const candidates = Array.isArray(request.candidateData) ? request.candidateData as Array<{ name?: string }> : [];
    if (!candidates.some((candidate) => candidate?.name === input.candidateName)) return res.status(400).json({ error: 'Select a candidate from the spreadsheet findings.' });
    await prisma.schedulingProposal.update({
      where: { id: request.id },
      data: { status: 'APPROVED', reviewedById: req.authUser!.userId, reviewedAt: new Date(), reviewNote: input.adminNote || input.candidateName },
    });
    await createFacilityNotification({
      facilityId: request.facilityId, type: NotificationType.GENERAL, title: 'Coverage request update',
      message: `Wezen Staffing has identified ${input.candidateName} for your ${request.clinicianRole} ${request.shiftType} request on ${request.shiftDate.toISOString().slice(0, 10)}. Our team will confirm the remaining details with you.`,
    });
    await createAdminAuditLog({ actorUserId: req.authUser!.userId, action: 'FACILITY_COVERAGE_CANDIDATE_APPROVED', entityType: 'SchedulingProposal', entityId: request.id, summary: `Internal admin approved ${input.candidateName} for ${request.facility.name}.`, detailsJson: { candidateName: input.candidateName, facilityNotified: true, candidateContacted: false, shiftAssigned: false } });
    res.json({ message: 'Candidate suggestion approved and shared with the facility. The candidate was not contacted or assigned.' });
  } catch (error) {
    if (error instanceof z.ZodError) return res.status(400).json({ error: 'Select a candidate to approve.' });
    res.status(500).json({ error: 'Unable to approve candidate suggestion' });
  }
});

app.post('/api/admin/scheduling/proposals', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const input = schedulingProposalSchema.parse(req.body);
    const shift = await prisma.shift.findUnique({ where: { id: input.shiftId }, include: { facility: true } });
    if (!shift) return res.status(404).json({ error: 'Shift not found' });
    if (shift.status === ShiftStatus.CANCELLED || shift.status === ShiftStatus.COMPLETED) {
      return res.status(400).json({ error: 'A proposal cannot be created for a cancelled or completed shift.' });
    }

    let latestImport = await prisma.schedulingImport.findFirst({ orderBy: { importedAt: 'desc' } });
    if (!latestImport) latestImport = await refreshSchedulingWorkbook(req.authUser!.userId);
    const dayStart = new Date(shift.date); dayStart.setUTCHours(0, 0, 0, 0);
    const dayEnd = new Date(dayStart); dayEnd.setUTCDate(dayEnd.getUTCDate() + 1);

    const [sheetRows, registeredAvailable, dnrs, conflicts] = await Promise.all([
      prisma.schedulingAvailability.findMany({
        where: { importId: latestImport.id, date: { gte: dayStart, lt: dayEnd }, shiftType: shift.shiftType,
          OR: [{ facilityId: shift.facilityId }, { facilityId: null }] },
      }),
      prisma.workerAvailability.findMany({
        where: { date: { gte: dayStart, lt: dayEnd }, shiftType: shift.shiftType,
          professional: { role: shift.role, approvedByWezen: true, user: { isActive: true } } },
        include: { professional: { include: { user: true } } },
      }),
      prisma.facilityDnr.findMany({ where: { facilityId: shift.facilityId }, select: { professionalId: true } }),
      prisma.shiftRequest.findMany({
        where: { status: RequestStatus.APPROVED, shiftId: { not: shift.id },
          shift: { date: { gte: dayStart, lt: dayEnd }, shiftType: shift.shiftType } },
        select: { professionalId: true },
      }),
    ]);
    const excludedProfessionalIds = new Set([...dnrs, ...conflicts].map((item) => item.professionalId));
    const candidates = new Map<string, any>();

    for (const row of sheetRows) {
      const key = normalizedPersonName(row.candidateName);
      const excluded = row.status === 'UNRESPONSIVE' || row.status === 'UNAVAILABLE' || row.status === 'SCHEDULED';
      const score = row.status === 'AVAILABLE' ? 100 : row.status === 'UNKNOWN' ? 25 : row.status === 'ALTERNATE_SHIFT' ? 15 : 0;
      candidates.set(key, {
        name: row.candidateName, professionalId: row.professionalId, registered: Boolean(row.professionalId),
        availability: row.status, score, eligible: !excluded && score > 0,
        outreachRequiresApproval: !row.professionalId || row.status === 'UNKNOWN',
        reason: row.status === 'AVAILABLE' ? 'Green workbook cell: available' :
          row.status === 'UNKNOWN' ? 'Blank workbook cell: availability must be confirmed' :
          row.status === 'ALTERNATE_SHIFT' ? `Workbook says ${row.rawValue || 'alternate shift'}` :
          row.status === 'REPLACEMENT_REQUIRED' ? 'Red workbook cell: replacement issue requires admin review' :
          row.status === 'UNRESPONSIVE' ? 'Yellow workbook row: candidate is unresponsive' :
          row.status === 'SCHEDULED' ? 'Already scheduled for this shift' : 'Workbook marks candidate unavailable',
        source: `${row.sheetName}!${row.sourceCell}`, note: row.note,
      });
    }
    for (const availability of registeredAvailable) {
      const professional = availability.professional;
      const name = `${professional.user.firstName || ''} ${professional.user.lastName || ''}`.trim() || professional.user.email;
      const key = normalizedPersonName(name);
      const blocked = excludedProfessionalIds.has(professional.id);
      const existing = candidates.get(key);
      candidates.set(key, {
        ...(existing || {}), name, professionalId: professional.id, registered: true,
        availability: blocked ? 'CONFLICT_OR_DNR' : 'AVAILABLE_IN_APP', score: blocked ? 0 : 120,
        eligible: !blocked, outreachRequiresApproval: false,
        reason: blocked ? 'Excluded because of a facility DNR or overlapping approved shift' : 'Confirmed available in the Wezen app',
        source: 'Wezen app availability', note: availability.note || existing?.note || null,
      });
    }
    const ranked = [...candidates.values()].sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
    const proposal = await prisma.schedulingProposal.create({
      data: {
        facilityId: shift.facilityId, shiftId: shift.id, createdById: req.authUser!.userId,
        status: 'PENDING_REVIEW', requestText: input.requestText || null, shiftDate: shift.date,
        shiftType: shift.shiftType, clinicianRole: shift.role, workersNeeded: shift.workersNeeded,
        candidateData: ranked, sourceImportId: latestImport.id,
      },
      include: { facility: true, shift: true },
    });
    await createAdminAuditLog({
      actorUserId: req.authUser!.userId, action: 'SCHEDULING_PROPOSAL_CREATED', entityType: 'SchedulingProposal',
      entityId: proposal.id, summary: `Created a private scheduling proposal for ${shift.facility.name}.`,
      detailsJson: { shiftId: shift.id, candidateCount: ranked.length, sourceImportId: latestImport.id },
    });
    res.status(201).json({ data: proposal });
  } catch (error) {
    if (error instanceof z.ZodError) return res.status(400).json({ error: 'Invalid scheduling request', details: error.issues });
    console.error('POST /api/admin/scheduling/proposals error:', error);
    res.status(500).json({ error: 'Failed to create scheduling proposal' });
  }
});

app.get('/api/admin/scheduling/proposals', requireRole('INTERNAL_ADMIN'), async (_req: AuthedRequest, res) => {
  const proposals = await prisma.schedulingProposal.findMany({
    include: { facility: true, shift: true, createdBy: { select: { firstName: true, lastName: true, email: true } }, reviewedBy: { select: { firstName: true, lastName: true, email: true } } },
    orderBy: { createdAt: 'desc' }, take: 50,
  });
  res.json({ data: proposals });
});

const schedulingReviewSchema = z.object({ status: z.enum(['APPROVED', 'REJECTED']), reviewNote: z.string().trim().max(1000).optional() });
app.post('/api/admin/scheduling/proposals/:proposalId/review', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const input = schedulingReviewSchema.parse(req.body);
    const proposal = await prisma.schedulingProposal.update({
      where: { id: String(req.params.proposalId) },
      data: { status: input.status, reviewNote: input.reviewNote || null, reviewedById: req.authUser!.userId, reviewedAt: new Date() },
    });
    await createAdminAuditLog({
      actorUserId: req.authUser!.userId, action: `SCHEDULING_PROPOSAL_${input.status}`, entityType: 'SchedulingProposal',
      entityId: proposal.id, summary: `${input.status === 'APPROVED' ? 'Approved' : 'Rejected'} scheduling proposal. No worker or facility was contacted.`,
      detailsJson: { reviewNote: input.reviewNote || null, outboundActions: 0 },
    });
    res.json({ data: proposal, message: 'Review saved. No shifts were assigned and no notifications were sent.' });
  } catch (error) {
    if (error instanceof z.ZodError) return res.status(400).json({ error: 'Invalid review', details: error.issues });
    res.status(500).json({ error: 'Failed to review scheduling proposal' });
  }
});

app.get('/api/admin/shifts', requireRole('INTERNAL_ADMIN'), async (_req: AuthedRequest, res) => {
  try {
    const shifts = await prisma.shift.findMany({
      include: {
        facility: true,
        _count: {
          select: {
            requests: true,
          },
        },
      },
      orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
    });

    res.json({
      data: shifts.map((shift) => ({
        id: shift.id,
        facilityId: shift.facilityId,
        facilityName: shift.facility.name,
        facilityCity: shift.facility.city,
        facilityState: shift.facility.state,
        role: shift.role,
        shiftType: shift.shiftType,
        date: shift.date,
        startTimeLabel: shift.startTimeLabel,
        endTimeLabel: shift.endTimeLabel,
        workersNeeded: shift.workersNeeded,
        status: shift.status,
        requestCount: shift._count.requests,
        payRateLabel: shift.payRateCents
          ? `$${(shift.payRateCents / 100).toFixed(2)}/hr`
          : 'Rate not listed',
      })),
    });
  } catch (error) {
    console.error('GET /api/admin/shifts error:', error);
    res.status(500).json({ error: 'Failed to fetch admin shifts' });
  }
});

app.get('/api/admin/shift-requests', requireRole('INTERNAL_ADMIN'), async (_req: AuthedRequest, res) => {
  try {
    const requests = await prisma.shiftRequest.findMany({
      include: {
        shift: {
          include: {
            facility: true,
          },
        },
        professional: {
          include: {
            user: true,
          },
        },
      },
      orderBy: [{ requestedAt: 'desc' }],
    });

    res.json({
      data: requests.map((request) => ({
        id: request.id,
        status: request.status,
        requestedAt: request.requestedAt,
        reviewedAt: request.reviewedAt,
        reviewNotes: request.reviewNotes,
        shift: {
          id: request.shift.id,
          role: request.shift.role,
          shiftType: request.shift.shiftType,
          date: request.shift.date,
          time: `${request.shift.startTimeLabel} - ${request.shift.endTimeLabel}`,
          facilityName: request.shift.facility.name,
          facilityCity: request.shift.facility.city,
          facilityState: request.shift.facility.state,
        },
        professional: {
          id: request.professional.id,
          firstName: request.professional.user.firstName,
          lastName: request.professional.user.lastName,
          email: request.professional.user.email,
          role: request.professional.role,
          city: request.professional.city,
          state: request.professional.state,
        },
      })),
    });
  } catch (error) {
    console.error('GET /api/admin/shift-requests error:', error);
    res.status(500).json({ error: 'Failed to fetch admin shift requests' });
  }
});

app.get('/api/facility/reports/shifts', requireRole('FACILITY_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const userId = req.authUser!.userId;
    const facilityId = await getFacilityIdForUser(userId);

    if (!facilityId) {
      return res.status(404).json({ error: 'Facility admin not found' });
    }

    const startDateRaw = String(req.query.startDate || '');
    const endDateRaw = String(req.query.endDate || '');

    if (!startDateRaw || !endDateRaw) {
      return res.status(400).json({ error: 'startDate and endDate are required' });
    }

    const startDate = new Date(startDateRaw);
    const endDate = new Date(endDateRaw);
    endDate.setHours(23, 59, 59, 999);

    if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
      return res.status(400).json({ error: 'Invalid date range' });
    }

    const shifts = await prisma.shift.findMany({
      where: {
        facilityId,
        date: {
          gte: startDate,
          lte: endDate,
        },
      },
      include: {
        facility: true,
        requests: {
          include: {
            professional: {
              include: {
                user: true,
              },
            },
          },
        },
      },
      orderBy: [{ date: 'asc' }],
    });

      const rows: any[] = [];

      for (const shift of shifts) {
      const approvedRequests = shift.requests.filter((r) => r.status === 'APPROVED');

      if (approvedRequests.length === 0) {
        rows.push(  
	  {
            shiftId: shift.id,
            date: shift.date,
            role: shift.role,
            shiftType: shift.shiftType,
            startTime: shift.startTimeLabel,
            endTime: shift.endTimeLabel,
            facilityName: shift.facility.name,
            shiftStatus: shift.status,
            requestStatus: 'NONE',
            workerName: null,
            workerEmail: null,
            workerPhone: null,
            completed: shift.status === 'COMPLETED',
            payRateCents: shift.payRateCents,
            specialInstructions: shift.specialInstructions,
          },
	  );
  continue;
}

    for (const request of approvedRequests) {
  rows.push({    
	shiftId: shift.id,
        date: shift.date,
        role: shift.role,
        shiftType: shift.shiftType,
        startTime: shift.startTimeLabel,
        endTime: shift.endTimeLabel,
        facilityName: shift.facility.name,
        shiftStatus: shift.status,
        requestStatus: request.status,
        workerName:
          [request.professional.user.firstName, request.professional.user.lastName]
            .filter(Boolean)
            .join(' ') || null,
        workerEmail: request.professional.user.email,
        workerPhone: request.professional.user.phone,
        completed: shift.status === 'COMPLETED',
        payRateCents: shift.payRateCents,
        specialInstructions: shift.specialInstructions,
        });
}
}

    const totalShifts = shifts.length;
    const filledShifts = shifts.filter((s) => s.status === 'FILLED' || s.status === 'COMPLETED').length;
    const completedShifts = shifts.filter((s) => s.status === 'COMPLETED').length;
    const cancelledShifts = shifts.filter((s) => s.status === 'CANCELLED').length;
    const unfilledShifts = shifts.filter((s) => s.status === 'UNFILLED').length;

    return res.json({
      data: {
        summary: {
          totalShifts,
          filledShifts,
          completedShifts,
          cancelledShifts,
          unfilledShifts,
          fillRate:
            totalShifts > 0
              ? Math.round((filledShifts / totalShifts) * 10000) / 100
              : 0,
        },
        rows,
      },
    });
  } catch (error) {
    console.error('GET /api/facility/reports/shifts error:', error);
    return res.status(500).json({ error: 'Failed to build facility shift report' });
  }
});

app.get('/api/facility/reports/shifts/export', requireRole('FACILITY_ADMIN'), async (req: AuthedRequest, res) => {  
  try {
    const userId = req.authUser!.userId;
    const facilityId = await getFacilityIdForUser(userId);

    if (!facilityId) {
      return res.status(404).json({ error: 'Facility admin not found' });
    }

    const startDateRaw = String(req.query.startDate || '');
    const endDateRaw = String(req.query.endDate || '');

    if (!startDateRaw || !endDateRaw) {
      return res.status(400).json({ error: 'startDate and endDate are required' });
    }

    const startDate = new Date(startDateRaw);
    const endDate = new Date(endDateRaw);
    endDate.setHours(23, 59, 59, 999);

    if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
      return res.status(400).json({ error: 'Invalid date range' });
    }

    const shifts = await prisma.shift.findMany({
      where: {
        facilityId,
        date: {
          gte: startDate,
          lte: endDate,
        },
      },
      include: {
        facility: true,
        requests: {
          include: {
            professional: {
              include: {
                user: true,
              },
            },
          },
        },
      },
      orderBy: [{ date: 'asc' }],
    });

      const rows: any[] = [];

      for (const shift of shifts) {
      const approvedRequests = shift.requests.filter((r) => r.status === 'APPROVED');

      if (approvedRequests.length === 0) {
        rows.push( 
          {
            shiftId: shift.id,
            date: shift.date,
            role: shift.role,
            shiftType: shift.shiftType,
            startTime: shift.startTimeLabel,
            endTime: shift.endTimeLabel,
            facilityName: shift.facility.name,
            shiftStatus: shift.status,
            requestStatus: 'NONE',
            workerName: null,
            workerEmail: null,
            workerPhone: null,
            completed: shift.status === 'COMPLETED',
            payRateCents: shift.payRateCents,
            specialInstructions: shift.specialInstructions,
          },
          );
  continue;
}

    for (const request of approvedRequests) {
  rows.push({   
        shiftId: shift.id,
        date: shift.date,
        role: shift.role,
        shiftType: shift.shiftType,
        startTime: shift.startTimeLabel,
        endTime: shift.endTimeLabel,
        facilityName: shift.facility.name,
        shiftStatus: shift.status,
        requestStatus: request.status,
        workerName:
          [request.professional.user.firstName, request.professional.user.lastName]
            .filter(Boolean)
            .join(' ') || null,
        workerEmail: request.professional.user.email,
        workerPhone: request.professional.user.phone,
        completed: shift.status === 'COMPLETED',
        payRateCents: shift.payRateCents,
        specialInstructions: shift.specialInstructions,
        });
}
}

const csvHeader = [
  'Date',
  'Role',
  'Shift Type',
  'Start Time',
  'End Time',
  'Worker Name',
  'Worker Email',
  'Status',
  'Completed',
  'Pay Rate',
];

const csvRows = rows.map((r) => [
  new Date(r.date).toLocaleDateString(),
  r.role,
  r.shiftType,
  r.startTime,
  r.endTime,
  r.workerName || '',
  r.workerEmail || '',
  r.shiftStatus,
  r.completed ? 'YES' : 'NO',
  r.payRateCents ? (r.payRateCents / 100).toFixed(2) : '',
]);

const csv = [
  csvHeader.join(','),
  ...csvRows.map((row) =>
    row.map((field) => `"${String(field).replace(/"/g, '""')}"`).join(',')
  ),
].join('\n');

res.setHeader('Content-Type', 'text/csv');
res.setHeader(
  'Content-Disposition',
  `attachment; filename="facility-shift-report.csv"`
);

return res.send(csv);
  } catch (error) {
    console.error('GET /api/facility/reports/shifts/export error:', error);
    return res.status(500).json({ error: 'Failed to export facility shift report' });
  }
});

app.get('/api/facility/dashboard', requireRole('FACILITY_ADMIN', 'FACILITY_STAFF'), async (req: AuthedRequest, res) => {
  try {
    const userId = req.authUser!.userId;
    const facilityId = await getFacilityIdForUser(userId);

    if (!facilityId) {
      return res.status(404).json({ error: 'Facility admin not found' });
    }

    const facility = await prisma.facility.findUnique({
      where: { id: facilityId },
      select: {
        id: true,
        name: true,
        defaultCnaRateCents: true,
        defaultLvnRateCents: true,
        defaultRnRateCents: true,
        allowRateOverride: true,
      },
    });

    const facilityStatus = await ensureFacilityIsActive(facilityId);
    if (!facilityStatus.ok) {
      clearAuthCookie(res);
      return res.status(403).json({ error: facilityStatus.error });
    }

    const [shifts, requests, workers, complianceDocs] = await Promise.all([
      prisma.shift.findMany({
        where: {
          facilityId,
        },
        include: {
          requests: {
            select: {
              status: true,
            },
          },
        },
      }),
      prisma.shiftRequest.findMany({
        where: {
          shift: {
            facilityId,
          },
        },
        include: {
          professional: {
            include: {
              user: true,
              documents: true,
            },
          },
          shift: true,
        },
      }),
      prisma.professionalProfile.findMany({
        where: {
          requests: {
            some: {
              shift: {
                facilityId,
              },
            },
          },
        },
        include: {
          user: true,
        },
      }),
      prisma.professionalDocument.findMany({
        where: {
          professional: {
            requests: {
              some: {
                shift: {
                  facilityId,
                },
              },
            },
          },
          status: {
            in: ['PENDING', 'REJECTED', 'EXPIRED'],
          },
        },
      }),
    ]);

    const openShifts = shifts.filter((shift) => shift.status === 'OPEN').length;

    const pendingRequests = requests.filter(
      (request) =>
        request.status === 'REQUESTED' || request.status === 'UNDER_REVIEW'
    ).length;

    const approvedRequests = requests.filter(
      (request) => request.status === 'APPROVED'
    ).length;

    const docsByWorker = new Map<string, typeof complianceDocs>();

    for (const doc of complianceDocs) {
      const workerDocs = docsByWorker.get(doc.professionalId) || [];
      workerDocs.push(doc);
      docsByWorker.set(doc.professionalId, workerDocs);
    }

    const complianceAlerts = Array.from(docsByWorker.values())
      .flatMap((docs) =>
        getCurrentDocumentsByCategory(docs)
          .filter((d) => !String(d.name || '').includes('-old'))
          .filter((d) => d.status === 'PENDING' || d.status === 'REJECTED' || d.status === 'EXPIRED' || isDocumentExpired(d))
      ).length;

    const activeWorkerIds = new Set(
      requests
        .filter(
          (request) =>
            request.status === 'APPROVED' &&
            request.shift.status === 'OPEN'
        )
        .map((request) => request.professionalId)
    );

    const activeWorkers = activeWorkerIds.size;

	const recentShifts = shifts
  .sort((a, b) => +new Date(b.date) - +new Date(a.date))
  .slice(0, 6)
  .map((shift) => {
    const approvedCount = shift.requests.filter(
      (r) => r.status === 'APPROVED'
    ).length;

    const activeApplicantCount = shift.requests.filter((r) =>
      [
        'REQUESTED',
        'UNDER_REVIEW',
        'APPROVED',
        'CANCELLATION_REQUESTED',
      ].includes(r.status)
    ).length;

    return {
      id: shift.id,
      role: shift.role,
      shiftType: shift.shiftType,
      date: shift.date,
      applicants: activeApplicantCount,
      approvedCount,
      status: shift.status,
    };
  });

    res.json({
      data: {
        stats: {
          openShifts,
          pendingRequests,
          approvedRequests,
          activeWorkers: workers.length,
          complianceAlerts,
        },
        facility: {
          id: facility?.id,
          name: facility?.name,
          defaultCnaRateCents: facility?.defaultCnaRateCents ?? null,
          defaultLvnRateCents: facility?.defaultLvnRateCents ?? null,
          defaultRnRateCents: facility?.defaultRnRateCents ?? null,
          allowRateOverride: facility?.allowRateOverride ?? false,
        },
        recentShifts,
      },
    });
  } catch (error) {
    console.error('GET /api/facility/dashboard error:', error);
    res.status(500).json({ error: 'Failed to fetch facility dashboard' });
  }
});

app.get('/api/facility/workers', requireRole('FACILITY_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const userId = req.authUser!.userId;
    const facilityId = await getFacilityIdForUser(userId);

    if (!facilityId) {
      return res.status(404).json({ error: 'Facility admin not found' });
    }

    const facilityStatus = await ensureFacilityIsActive(facilityId);
    if (!facilityStatus.ok) {
       clearAuthCookie(res);
       return res.status(403).json({ error: facilityStatus.error });
    }

    const requests = await prisma.shiftRequest.findMany({
      where: {
        shift: {
          facilityId,
        },
      },
      include: {
        professional: {
          include: {
            user: true,
          },
        },
      },
      orderBy: [{ requestedAt: 'desc' }],
    });

    const grouped = new Map<string, {
      id: string;
      firstName: string | null;
      lastName: string | null;
      email: string;
      role: string;
      city: string | null;
      state: string | null;
      totalRequests: number;
      approvedCount: number;
      lastRequestedAt: Date | null;
    }>();

    for (const request of requests) {
      const p = request.professional;
      const existing = grouped.get(p.id);

      if (!existing) {
        grouped.set(p.id, {
          id: p.id,
          firstName: p.user.firstName ?? null,
          lastName: p.user.lastName ?? null,
          email: p.user.email,
          role: p.role,
          city: p.city ?? null,
          state: p.state ?? null,
          totalRequests: 1,
          approvedCount: request.status === 'APPROVED' ? 1 : 0,
          lastRequestedAt: request.requestedAt,
        });
      } else {
        existing.totalRequests += 1;
        if (request.status === 'APPROVED') {
          existing.approvedCount += 1;
        }
        if (!existing.lastRequestedAt || request.requestedAt > existing.lastRequestedAt) {
          existing.lastRequestedAt = request.requestedAt;
        }
      }
    }

    const favoriteRows = await prisma.$queryRaw<Array<{ professionalId: string }>>`
      SELECT "professionalId" FROM "FacilityFavorite" WHERE "facilityId" = ${facilityId}
    `;
    const favoriteIds = new Set(favoriteRows.map((row) => row.professionalId));

    const workers = Array.from(grouped.values()).sort((a, b) => {
      const aTime = a.lastRequestedAt ? +new Date(a.lastRequestedAt) : 0;
      const bTime = b.lastRequestedAt ? +new Date(b.lastRequestedAt) : 0;
      return bTime - aTime;
    }).map((worker) => ({
      ...worker,
      isFavorite: favoriteIds.has(worker.id),
    }));

    res.json({ data: workers });
  } catch (error) {
    console.error('GET /api/facility/workers error:', error);
    res.status(500).json({ error: 'Failed to fetch facility workers' });
  }
});

app.get('/api/facility/workers/:professionalId', requireRole('FACILITY_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const professionalId = String(req.params.professionalId || '');
    const userId = req.authUser!.userId;
    const facilityId = await getFacilityIdForUser(userId);

    if (!professionalId) {
      return res.status(400).json({ error: 'professionalId is required' });
    }

    if (!facilityId) {
      return res.status(404).json({ error: 'Facility admin not found' });
    }

    const worker = await prisma.professionalProfile.findUnique({
      where: { id: professionalId },
      include: {
        user: true,
        documents: true,
        requests: {
          include: {
            shift: true,
          },
          orderBy: [{ requestedAt: 'desc' }],
        },
      },
    });

    if (!worker) {
      return res.status(404).json({ error: 'Worker not found' });
    }

    const hasFacilityRelationship = worker.requests.some(
      (request) => request.shift.facilityId === facilityId
    );

    if (!hasFacilityRelationship) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    res.json({
      data: {
        id: worker.id,
        firstName: worker.user.firstName,
        lastName: worker.user.lastName,
        email: worker.user.email,
        phone: worker.user.phone,
        role: worker.role,
        city: worker.city,
        state: worker.state,
        documents: getFacilityShareableDocuments(worker.documents)
          .map((doc) => ({
            id: doc.id,
            name: doc.name,
            category: doc.category,
            status: doc.status,
            expiresAt: doc.expiresAt,
            notes: doc.notes,
            createdAt: doc.createdAt,
          })),
      },
    });
  } catch (error) {
    console.error('GET /api/facility/workers/:professionalId error:', error);
    res.status(500).json({ error: 'Failed to fetch facility worker detail' });
  }
});

app.get('/api/facility/compliance', requireRole('FACILITY_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const userId = req.authUser!.userId;
    const facilityId = await getFacilityIdForUser(userId);

    if (!facilityId) {
      return res.status(404).json({ error: 'Facility admin not found' });
    }

    const facilityStatus = await ensureFacilityIsActive(facilityId);
    if (!facilityStatus.ok) {
      clearAuthCookie(res);
      return res.status(403).json({ error: facilityStatus.error });
    }

    const workers = await prisma.professionalProfile.findMany({
      where: {
        requests: {
          some: {
            shift: {
              facilityId,
            },
          },
        },
      },
      include: {
        user: true,
        documents: true,
      },
    });

    const alerts = workers.flatMap((worker) => {
      const items: Array<{
        workerId: string;
        workerName: string;
        role: string;
        issue: string;
        severity: 'HIGH' | 'MEDIUM';
      }> = [];

      const currentDocs = getFacilityShareableDocuments(worker.documents);

      const pendingDocs = currentDocs.filter((d) => d.status === 'PENDING');
      const rejectedDocs = currentDocs.filter((d) => d.status === 'REJECTED');
      const expiredDocs = currentDocs.filter((d) => d.status === 'EXPIRED' || isDocumentExpired(d));

      if (pendingDocs.length > 0) {
        items.push({
          workerId: worker.id,
          workerName: `${worker.user.firstName ?? ''} ${worker.user.lastName ?? ''}`.trim(),
          role: worker.role,
          issue: `${pendingDocs.length} document(s) pending review`,
          severity: 'MEDIUM',
        });
      }

      if (rejectedDocs.length > 0) {
        items.push({
          workerId: worker.id,
          workerName: `${worker.user.firstName ?? ''} ${worker.user.lastName ?? ''}`.trim(),
          role: worker.role,
          issue: `${rejectedDocs.length} document(s) rejected`,
          severity: 'HIGH',
        });
      }

      if (expiredDocs.length > 0) {
        items.push({
          workerId: worker.id,
          workerName: `${worker.user.firstName ?? ''} ${worker.user.lastName ?? ''}`.trim(),
          role: worker.role,
          issue: `${expiredDocs.length} document(s) expired`,
          severity: 'HIGH',
        });
      }

      return items;
    });

    res.json({
      data: {
        summary: {
          highPriority: alerts.filter((a) => a.severity === 'HIGH').length,
          mediumPriority: alerts.filter((a) => a.severity === 'MEDIUM').length,
          totalAlerts: alerts.length,
        },
        alerts,
      },
    });
  } catch (error) {
    console.error('GET /api/facility/compliance error:', error);
    res.status(500).json({ error: 'Failed to fetch compliance alerts' });
  }
});

app.get('/api/facility/settings', requireRole('FACILITY_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const userId = req.authUser!.userId;
    const facilityId = await getFacilityIdForUser(userId);

    if (!facilityId) {
      return res.status(404).json({ error: 'Facility admin not found' });
    }

    const facilityStatus = await ensureFacilityIsActive(facilityId);
    if (!facilityStatus.ok) {
      clearAuthCookie(res);
      return res.status(403).json({ error: facilityStatus.error });
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        firstName: true,
        lastName: true,
        email: true,
        phone: true,
        notificationEmail: true,
      },
    });

    const facility = await prisma.facility.findUnique({
      where: { id: facilityId },
      select: {
        id: true,
        name: true,
        facilityType: true,
        addressLine1: true,
        addressLine2: true,
        city: true,
        state: true,
        zipCode: true,
        contactEmail: true,
        contactPhone: true,
        defaultCnaRateCents: true,
        defaultLvnRateCents: true,
        defaultRnRateCents: true,
        allowRateOverride: true,
      },
    });

    if (!facility) {
      return res.status(404).json({ error: 'Facility not found' });
    }

    res.json({
      data: {
        ...facility,
        firstName: user?.firstName || null,
        lastName: user?.lastName || null,
        email: user?.email || null,
        phone: user?.phone || null,
        notificationEmail: user?.notificationEmail || null,
      },
    });
  } catch (error) {
    console.error('GET /api/facility/settings error:', error);
    res.status(500).json({ error: 'Failed to fetch facility settings' });
  }
});

app.put('/api/facility/settings', requireRole('FACILITY_ADMIN'), async (req: AuthedRequest, res) => {
  const parsed = updateFacilitySettingsSchema.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  try {
    const userId = req.authUser!.userId;
    const facilityId = await getFacilityIdForUser(userId);

    if (!facilityId) {
      return res.status(404).json({ error: 'Facility admin not found' });
    }

    const facilityStatus = await ensureFacilityIsActive(facilityId);
    if (!facilityStatus.ok) {
      clearAuthCookie(res);
      return res.status(403).json({ error: facilityStatus.error });
    }

    const facility = await prisma.facility.update({
      where: { id: facilityId },
      data: {
        name: parsed.data.name,
        facilityType: parsed.data.facilityType,
        addressLine1: parsed.data.addressLine1 ?? null,
        addressLine2: parsed.data.addressLine2 ?? null,
        city: parsed.data.city,
        state: parsed.data.state,
        zipCode: parsed.data.zipCode,
        contactEmail: parsed.data.contactEmail,
        contactPhone: parsed.data.contactPhone,
        defaultCnaRateCents: parsed.data.defaultCnaRateCents ?? null,
        defaultLvnRateCents: parsed.data.defaultLvnRateCents ?? null,
        defaultRnRateCents: parsed.data.defaultRnRateCents ?? null,
        allowRateOverride: parsed.data.allowRateOverride ?? false,
        defaultAmStartTimeLabel: parsed.data.defaultAmStartTimeLabel || '7:00 AM',
        defaultAmEndTimeLabel: parsed.data.defaultAmEndTimeLabel || '3:30 PM',
        defaultPmStartTimeLabel: parsed.data.defaultPmStartTimeLabel || '3:00 PM',
        defaultPmEndTimeLabel: parsed.data.defaultPmEndTimeLabel || '11:30 PM',
        defaultNocStartTimeLabel: parsed.data.defaultNocStartTimeLabel || '11:00 PM',
        defaultNocEndTimeLabel: parsed.data.defaultNocEndTimeLabel || '7:30 AM',
      },
    });

    const user = await prisma.user.update({
      where: { id: userId },
      data: {
        firstName: parsed.data.firstName ?? null,
        lastName: parsed.data.lastName ?? null,
        phone: parsed.data.phone ?? null,
        notificationEmail: parsed.data.notificationEmail ?? null,
      },
    });

    res.json({
      data: {
        id: facility.id,
        name: facility.name,
        facilityType: facility.facilityType,
        addressLine1: facility.addressLine1,
        addressLine2: facility.addressLine2,
        city: facility.city,
        state: facility.state,
        zipCode: facility.zipCode,
        contactEmail: facility.contactEmail,
        contactPhone: facility.contactPhone,
        defaultCnaRateCents: facility.defaultCnaRateCents,
        defaultLvnRateCents: facility.defaultLvnRateCents,
        defaultRnRateCents: facility.defaultRnRateCents,
        allowRateOverride: facility.allowRateOverride,
        defaultAmStartTimeLabel: facility.defaultAmStartTimeLabel,
        defaultAmEndTimeLabel: facility.defaultAmEndTimeLabel,
        defaultPmStartTimeLabel: facility.defaultPmStartTimeLabel,
        defaultPmEndTimeLabel: facility.defaultPmEndTimeLabel,
        defaultNocStartTimeLabel: facility.defaultNocStartTimeLabel,
        defaultNocEndTimeLabel: facility.defaultNocEndTimeLabel,
        firstName: user.firstName,
        lastName: user.lastName,
        email: user.email,
        phone: user.phone,
        notificationEmail: user.notificationEmail,
      },
    });
  } catch (error) {
    console.error('PUT /api/facility/settings error:', error);
    res.status(500).json({ error: 'Failed to update facility settings' });
  }
});

app.get('/api/facility/favorites', requireRole('FACILITY_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const userId = req.authUser!.userId;
    const facilityId = await getFacilityIdForUser(userId);

    if (!facilityId) {
      return res.status(404).json({ error: 'Facility admin not found' });
    }

    const rows = await prisma.$queryRaw<Array<{
      id: string;
      firstName: string | null;
      lastName: string | null;
      email: string;
      role: string;
      city: string | null;
      state: string | null;
      approvedCount: bigint;
      favoritedAt: Date;
    }>>`
      SELECT
        p."id",
        u."firstName",
        u."lastName",
        u."email",
        p."role",
        p."city",
        p."state",
        f."createdAt" AS "favoritedAt",
        COALESCE(COUNT(sr."id"), 0) AS "approvedCount"
      FROM "FacilityFavorite" f
      JOIN "ProfessionalProfile" p ON p."id" = f."professionalId"
      JOIN "User" u ON u."id" = p."userId"
      LEFT JOIN "ShiftRequest" sr
        ON sr."professionalId" = p."id"
       AND sr."status" = 'APPROVED'
       AND sr."shiftId" IN (SELECT "id" FROM "Shift" WHERE "facilityId" = ${facilityId})
      WHERE f."facilityId" = ${facilityId}
      GROUP BY p."id", u."firstName", u."lastName", u."email", p."role", p."city", p."state", f."createdAt"
      ORDER BY f."createdAt" DESC
    `;

    res.json({
      data: rows.map((row) => ({
        ...row,
        approvedCount: Number(row.approvedCount || 0),
        isFavorite: true,
      })),
    });
  } catch (error) {
    console.error('GET /api/facility/favorites error:', error);
    res.status(500).json({ error: 'Failed to fetch favorite workers' });
  }
});

app.post('/api/facility/favorites/:professionalId', requireRole('FACILITY_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const professionalId = String(req.params.professionalId || '');
    const userId = req.authUser!.userId;
    const facilityId = await getFacilityIdForUser(userId);

    if (!facilityId) return res.status(404).json({ error: 'Facility admin not found' });
    if (!professionalId) return res.status(400).json({ error: 'professionalId is required' });

    const relationshipCount = await prisma.shiftRequest.count({
      where: {
        professionalId,
        shift: { facilityId },
      },
    });

    if (relationshipCount === 0) {
      return res.status(403).json({ error: 'Worker is not connected to this facility yet' });
    }

    const id = `fav_${Date.now()}_${Math.random().toString(36).slice(2)}`;

    await prisma.$executeRaw`
      INSERT INTO "FacilityFavorite" ("id", "facilityId", "professionalId")
      VALUES (${id}, ${facilityId}, ${professionalId})
      ON CONFLICT ("facilityId", "professionalId") DO NOTHING
    `;

    res.json({ data: { professionalId, isFavorite: true } });
  } catch (error) {
    console.error('POST /api/facility/favorites/:professionalId error:', error);
    res.status(500).json({ error: 'Failed to favorite worker' });
  }
});

app.delete('/api/facility/favorites/:professionalId', requireRole('FACILITY_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const professionalId = String(req.params.professionalId || '');
    const userId = req.authUser!.userId;
    const facilityId = await getFacilityIdForUser(userId);

    if (!facilityId) return res.status(404).json({ error: 'Facility admin not found' });
    if (!professionalId) return res.status(400).json({ error: 'professionalId is required' });

    await prisma.$executeRaw`
      DELETE FROM "FacilityFavorite"
      WHERE "facilityId" = ${facilityId}
        AND "professionalId" = ${professionalId}
    `;

    res.json({ data: { professionalId, isFavorite: false } });
  } catch (error) {
    console.error('DELETE /api/facility/favorites/:professionalId error:', error);
    res.status(500).json({ error: 'Failed to remove favorite worker' });
  }
});

app.get('/api/worker/shifts/:shiftId', requireRole('PROFESSIONAL'), async (req: AuthedRequest, res) => {
  try {
    const shiftId = String(req.params.shiftId || '');

    if (!shiftId) {
      return res.status(400).json({ error: 'shiftId is required' });
    }

    const shift = await prisma.shift.findUnique({
      where: { id: shiftId },
      include: {
        facility: true,
        requests: {
          select: {
            status: true,
          },
        },
      },
    });

    if (!shift) {
      return res.status(404).json({ error: 'Shift not found' });
    }

    if (shift.status !== 'OPEN') {
      return res.status(400).json({ error: 'This shift is no longer open' });
    }

    if (!shift.facility.isActive) {
      return res.status(403).json({
        error: 'This facility is inactive and is no longer accepting shift requests',
      });
    }

    const approvedCount = shift.requests.filter((r) => r.status === 'APPROVED').length;
    const pendingCount = shift.requests.filter(
      (r) => r.status === 'REQUESTED' || r.status === 'UNDER_REVIEW'
    ).length;

    const workersNeeded = shift.workersNeeded;
    let fillStatus: 'OPEN' | 'PARTIAL' | 'FILLED' = 'OPEN';

    if (approvedCount > 0 && approvedCount < workersNeeded) {
      fillStatus = 'PARTIAL';
    }

    if (approvedCount >= workersNeeded) {
      fillStatus = 'FILLED';
    }

    res.json({
      data: {
        id: shift.id,
        facilityId: shift.facilityId,
        facilityName: shift.facility.name,
        city: shift.facility.city,
        state: shift.facility.state,
        role: shift.role,
        shiftType: shift.shiftType,
        date: shift.date,
        time: `${shift.startTimeLabel} - ${shift.endTimeLabel}`,
        startTimeLabel: shift.startTimeLabel,
        endTimeLabel: shift.endTimeLabel,
        workersNeeded: shift.workersNeeded,
        fillCount: approvedCount,
        pendingCount,
        fillStatus,
        fillLabel: `${approvedCount}/${workersNeeded} filled`,
        status: shift.status,
        payRateLabel: shift.payRateCents
          ? `$${(shift.payRateCents / 100).toFixed(2)}/hr`
          : 'Rate not listed',
        specialInstructions: shift.specialInstructions || '',
      },
    });
  } catch (error) {
    console.error('GET /api/worker/shifts/:shiftId error:', error);
    res.status(500).json({ error: 'Failed to fetch shift detail' });
  }
});

app.get('/api/admin/settings', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const userId = req.authUser!.userId;

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        notificationEmail: true,
        notifyNewWorkerSignup: true,
        notifyDocumentUploads: true,
        notifyAgreementSigned: true,
        notifyWorkerReadyForReview: true,
      },
    });

    if (!user) {
      return res.status(404).json({ error: 'Admin user not found' });
    }

    res.json({
      data: {
        userId: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        notificationEmail: user.notificationEmail,
        notifyNewWorkerSignup: user.notifyNewWorkerSignup,
        notifyDocumentUploads: user.notifyDocumentUploads,
        notifyAgreementSigned: user.notifyAgreementSigned,
        notifyWorkerReadyForReview: user.notifyWorkerReadyForReview,
      },
    });
  } catch (error) {
    console.error('GET /api/admin/settings error:', error);
    res.status(500).json({ error: 'Failed to fetch admin settings' });
  }
});

app.put('/api/admin/settings', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  const parsed = adminSettingsSchema.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  try {
    const userId = req.authUser!.userId;

    const updated = await prisma.user.update({
      where: { id: userId },
      data: {
        firstName: parsed.data.firstName || null,
        lastName: parsed.data.lastName || null,
        notificationEmail: parsed.data.notificationEmail || null,
        notifyNewWorkerSignup: parsed.data.notifyNewWorkerSignup,
        notifyDocumentUploads: parsed.data.notifyDocumentUploads,
        notifyAgreementSigned: parsed.data.notifyAgreementSigned,
        notifyWorkerReadyForReview: parsed.data.notifyWorkerReadyForReview,
      },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        notificationEmail: true,
        notifyNewWorkerSignup: true,
        notifyDocumentUploads: true,
        notifyAgreementSigned: true,
        notifyWorkerReadyForReview: true,
      },
    });

    res.json({ data: updated });
  } catch (error) {
    console.error('PUT /api/admin/settings error:', error);
    res.status(500).json({ error: 'Failed to update admin settings' });
  }
});


app.post(
  '/api/admin/backfill-worker-codes',
  requireRole('INTERNAL_ADMIN'),
  async (_req: AuthedRequest, res) => {
    try {
      const users = await prisma.user.findMany({
        where: {
          workerCode: null,
          professional: {
            approvedByWezen: true,
          },
        },
        select: {
          id: true,
          email: true,
        },
        orderBy: {
          createdAt: 'asc',
        },
      });

      let next = 100001;

      for (const user of users) {
        await prisma.user.update({
          where: {
            id: user.id,
          },
          data: {
            workerCode: `WZN-${next}`,
          },
        });

        next++;
      }

      const count = await prisma.user.count({
        where: {
          workerCode: {
            not: null,
          },
        },
      });

      res.json({
        success: true,
        updated: users.length,
        totalWithWorkerCodes: count,
      });
    } catch (error) {
      console.error('Backfill worker codes failed:', error);

      res.status(500).json({
        error: 'Backfill failed',
      });
    }
  }
);

app.post('/api/admin/change-password', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  const parsed = adminChangePasswordSchema.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  try {
    const userId = req.authUser!.userId;

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        passwordHash: true,
      },
    });

    if (!user) {
      return res.status(404).json({ error: 'Admin user not found' });
    }

    if (!user.passwordHash) {
      return res.status(400).json({ error: 'Password is not configured for this account' });
    }

    const valid = await verifyPassword(parsed.data.currentPassword, user.passwordHash);

    if (!valid) {
      return res.status(400).json({ error: 'Current password is incorrect' });
    }

    const newPasswordHash = await hashPassword(parsed.data.newPassword);

    await prisma.user.update({
      where: { id: userId },
      data: {
        passwordHash: newPasswordHash,
      },
    });

    res.json({ ok: true });
  } catch (error) {
    console.error('POST /api/admin/change-password error:', error);
    res.status(500).json({ error: 'Failed to change password' });
  }
});

app.get('/api/documents/:id/view', requireAuth, async (req: AuthedRequest, res) => {
  try {
    const id = String(req.params.id || '');
    const userId = req.authUser!.userId;
    const role = req.authUser!.role;

    const access = await canUserAccessDocument(userId, role, id);

    if (!access.ok || !access.document) {
      return res
        .status(access.error === 'Document not found' ? 404 : 403)
        .json({ error: access.error });
    }

    const doc = access.document;

    if (doc.storageProvider === 'ONEDRIVE' && doc.oneDriveItemId) {
      const fileBuffer = await downloadOneDriveFileBuffer(doc.oneDriveItemId);

      if (doc.mimeType) {
        res.setHeader('Content-Type', doc.mimeType);
      } else {
        res.setHeader('Content-Type', 'application/octet-stream');
      }

      res.setHeader('Content-Disposition', `inline; filename="${doc.name}"`);
      return res.send(fileBuffer);
    }

    const filePath = getUploadsFilePathFromUrl(doc.fileUrl);

    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'File not found on disk' });
    }

    return res.sendFile(filePath);
  } catch (error) {
    console.error('GET /api/documents/:id/view error:', error);
    return res.status(500).json({ error: 'Failed to view document' });
  }
});

app.get('/api/documents/:id/download', requireAuth, async (req: AuthedRequest, res) => {
  try {
    const id = String(req.params.id || '');
    const userId = req.authUser!.userId;
    const role = req.authUser!.role;

    const access = await canUserAccessDocument(userId, role, id);

    if (!access.ok || !access.document) {
      return res
        .status(access.error === 'Document not found' ? 404 : 403)
        .json({ error: access.error });
    }

    const doc = access.document;

    if (doc.storageProvider === 'ONEDRIVE' && doc.oneDriveItemId) {
      const fileBuffer = await downloadOneDriveFileBuffer(doc.oneDriveItemId);

      if (doc.mimeType) {
        res.setHeader('Content-Type', doc.mimeType);
      } else {
        res.setHeader('Content-Type', 'application/octet-stream');
      }

      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${safeDownloadName({
          category: doc.category,
          id: doc.id,
          name: doc.name,
          mimeType: doc.mimeType,
        })}"`
      );

      return res.send(fileBuffer);
    }

    const filePath = getUploadsFilePathFromUrl(doc.fileUrl);

    console.log('Document download debug', {
      documentId: doc.id,
      fileUrl: doc.fileUrl,
      filePath,
      exists: fs.existsSync(filePath),
      storageProvider: doc.storageProvider,
      oneDriveItemId: doc.oneDriveItemId,
    });

    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'File not found on disk' });
    }

    return res.download(filePath, doc.name);
  } catch (error) {
    console.error('GET /api/documents/:id/download error:', error);
    return res.status(500).json({ error: 'Failed to download document' });
  }
});

app.get('/api/facility/workers/:workerId/documents/download-all', requireRole('FACILITY_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const workerId = String(req.params.workerId || '');
    const userId = req.authUser!.userId;
    const facilityId = await getFacilityIdForUser(userId);

    if (!facilityId) {
      return res.status(404).json({ error: 'Facility admin not found' });
    }

    const worker = await prisma.professionalProfile.findUnique({
      where: { id: workerId },
      include: {
        user: true,
        requests: {
          include: {
            shift: {
              select: {
                facilityId: true,
              },
            },
          },
        },
        documents: {
          orderBy: [{ createdAt: 'desc' }],
        },
      },
    });

    if (!worker) {
      return res.status(404).json({ error: 'Worker not found' });
    }

    const belongsToFacility = worker.requests.some(
      (request) => request.shift.facilityId === facilityId
    );

    if (!belongsToFacility) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const downloadableDocuments = getFacilityShareableDocuments(worker.documents);

    if (!downloadableDocuments.length) {
      return res.status(404).json({ error: 'No documents found' });
    }

    const fullName =
      [worker.user.firstName, worker.user.lastName].filter(Boolean).join('_') ||
      worker.user.email ||
      'worker';

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${fullName}_documents.zip"`);

    const archive = archiver('zip', { zlib: { level: 9 } });

    archive.on('error', (err: Error) => {
      throw err;
    });

    archive.pipe(res);

    for (const doc of downloadableDocuments) {
  try {
    if (doc.storageProvider === 'ONEDRIVE' && doc.oneDriveItemId) {
      const fileBuffer = await downloadOneDriveFileBuffer(doc.oneDriveItemId);
      archive.append(fileBuffer, { name: safeDownloadName(doc) });
      continue;
    }

    const filePath = getUploadsFilePathFromUrl(doc.fileUrl);

    console.log('ZIP document debug', {
      docId: doc.id,
      name: doc.name,
      fileUrl: doc.fileUrl,
      filePath,
      exists: fs.existsSync(filePath),
      storageProvider: doc.storageProvider,
      oneDriveItemId: doc.oneDriveItemId,
    });

    if (fs.existsSync(filePath)) {
      archive.file(filePath, { name: safeDownloadName(doc) });
    }
  } catch (docError) {
    console.error('Facility ZIP document failed:', {
      docId: doc.id,
      name: doc.name,
      error: docError,
    });
  }
}

await archive.finalize();
  } catch (error) {
    console.error('GET /api/facility/workers/:workerId/documents/download-all error:', error);
    return res.status(500).json({ error: 'Failed to download all documents' });
  }
});


const sendWorkerDocumentPackageSchema = z.object({
  recipientEmail: z.string().trim().min(1),
  facilityId: z.string().trim().optional().nullable(),
  facilityName: z.string().trim().max(200).optional().nullable(),
  documentIds: z.array(z.string().min(1)).min(1),
  includeCandidateContactInfo: z.boolean().optional().default(false),
  message: z.string().trim().max(3000).optional().nullable(),
});

async function loadPackageDocumentBuffer(doc: any): Promise<Buffer | null> {
  if (doc.storageProvider === 'ONEDRIVE' && doc.oneDriveItemId) {
    return downloadOneDriveFileBuffer(doc.oneDriveItemId);
  }

  const filePath = getUploadsFilePathFromUrl(doc.fileUrl);
  return fs.existsSync(filePath)
    ? fsPromises.readFile(filePath)
    : null;
}

type LoadedPackageDocument = {
  doc: any;
  buffer: Buffer;
  fileName: string;
};

async function loadPackageDocuments(
  documents: Array<any>
): Promise<LoadedPackageDocument[]> {
  const loaded: LoadedPackageDocument[] = [];

  // Download each OneDrive item exactly once for the whole send operation.
  // Keeping this sequential also avoids Microsoft Graph throttling when a
  // worker has many documents.
  for (const doc of documents) {
    const buffer = await loadPackageDocumentBuffer(doc);
    if (!buffer) continue;

    loaded.push({
      doc,
      buffer,
      fileName: safeDownloadName(doc),
    });
  }

  return loaded;
}

async function optimizePackageDocument(
  buffer: Buffer,
  doc: any,
  fileName: string
): Promise<{ buffer: Buffer; fileName: string; optimized: boolean }> {
  if (buffer.length < 500 * 1024) {
    return { buffer, fileName, optimized: false };
  }

  const mimeType = String(doc.mimeType || '').toLowerCase();
  const extension = path.extname(fileName).toLowerCase();

  try {
    if (
      mimeType.startsWith('image/') ||
      ['.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif'].includes(extension)
    ) {
      const optimizedBuffer = await sharp(buffer)
        .rotate()
        .resize({
          width: 1800,
          height: 1800,
          fit: 'inside',
          withoutEnlargement: true,
        })
        .flatten({ background: '#ffffff' })
        .jpeg({ quality: 76, mozjpeg: true })
        .toBuffer();

      if (optimizedBuffer.length < buffer.length) {
        const optimizedName =
          `${fileName.slice(0, fileName.length - extension.length)}.jpg`;
        return {
          buffer: optimizedBuffer,
          fileName: optimizedName,
          optimized: true,
        };
      }
    }

    if (mimeType === 'application/pdf' || extension === '.pdf') {
      const tempDirectory = await fsPromises.mkdtemp(
        path.join(os.tmpdir(), 'wezen-document-package-')
      );
      const inputPath = path.join(tempDirectory, 'input.pdf');
      const outputPath = path.join(tempDirectory, 'output.pdf');

      try {
        await fsPromises.writeFile(inputPath, buffer);
        await execFileAsync('gs', [
          '-sDEVICE=pdfwrite',
          '-dCompatibilityLevel=1.4',
          '-dPDFSETTINGS=/ebook',
          '-dDetectDuplicateImages=true',
          '-dCompressFonts=true',
          '-dNOPAUSE',
          '-dQUIET',
          '-dBATCH',
          `-sOutputFile=${outputPath}`,
          inputPath,
        ], { timeout: 120_000 });

        const optimizedBuffer = await fsPromises.readFile(outputPath);
        if (optimizedBuffer.length < buffer.length) {
          return {
            buffer: optimizedBuffer,
            fileName,
            optimized: true,
          };
        }
      } finally {
        await fsPromises.rm(tempDirectory, { recursive: true, force: true });
      }
    }
  } catch (error) {
    console.warn('Document package optimization skipped for one file', {
      documentId: doc.id,
      name: doc.name,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  return { buffer, fileName, optimized: false };
}

async function createZipBuffer(
  documents: LoadedPackageDocument[],
  optimizeDocuments = false
): Promise<Buffer> {
  const { PassThrough } = await import('stream');

  return await new Promise<Buffer>((resolve, reject) => {
    const archive = archiver('zip', { zlib: { level: 9 } });
    const output = new PassThrough();
    const chunks: Buffer[] = [];

    output.on('data', (chunk) =>
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    );

    output.on('end', () => resolve(Buffer.concat(chunks)));
    output.on('error', reject);
    archive.on('error', reject);

    archive.pipe(output);

    (async () => {
      try {
        for (const loaded of documents) {
          const packaged = optimizeDocuments
            ? await optimizePackageDocument(
                loaded.buffer,
                loaded.doc,
                loaded.fileName
              )
            : {
                buffer: loaded.buffer,
                fileName: loaded.fileName,
                optimized: false,
              };

          archive.append(packaged.buffer, {
            name: packaged.fileName,
          });
        }

        await archive.finalize();
      } catch (error) {
        reject(error);
      }
    })();
  });
}

app.post(
  '/api/admin/workers/:professionalId/documents/send-package',
  requireRole('INTERNAL_ADMIN'),
  async (req: AuthedRequest, res) => {
    const parsed = sendWorkerDocumentPackageSchema.safeParse(req.body);

    if (!parsed.success) {
      return res.status(400).json({
        error: parsed.error.flatten(),
      });
    }

    const recipientEmails = [...new Set(
      parsed.data.recipientEmail.split(/[;,]/).map((email) => email.trim().toLowerCase()).filter(Boolean)
    )];
    const invalidRecipient = recipientEmails.find((email) => !z.string().email().safeParse(email).success);
    if (!recipientEmails.length || recipientEmails.length > 10 || invalidRecipient) {
      return res.status(400).json({
        error: invalidRecipient
          ? `Invalid recipient email: ${invalidRecipient}`
          : 'Enter between 1 and 10 recipient email addresses.',
      });
    }
    const recipientEmailHeader = recipientEmails.join(', ');

    try {
      const professionalId =
        String(req.params.professionalId || '');

      const worker =
        await prisma.professionalProfile.findUnique({
          where: { id: professionalId },
          include: {
            user: true,
            documents: {
              orderBy: [{ createdAt: 'desc' }],
            },
          },
        });

      if (!worker) {
        return res.status(404).json({
          error: 'Worker not found',
        });
      }

      const currentDocuments = getFacilityShareableDocuments(worker.documents);

      const allowedIds =
        new Set(currentDocuments.map((doc) => doc.id));

      const requestedIds =
        new Set(parsed.data.documentIds);

      const selectedDocuments =
        currentDocuments.filter((doc) =>
          requestedIds.has(doc.id)
        );

      if (
        selectedDocuments.length !== requestedIds.size ||
        selectedDocuments.some((doc) => !allowedIds.has(doc.id))
      ) {
        return res.status(400).json({
          error:
            'One or more selected documents are not current documents for this worker.',
        });
      }

      let facilityName =
        parsed.data.facilityName?.trim() || null;

      if (parsed.data.facilityId) {
        const facility =
          await prisma.facility.findUnique({
            where: {
              id: parsed.data.facilityId,
            },
            select: {
              id: true,
              name: true,
            },
          });

        if (!facility) {
          return res.status(400).json({
            error: 'Selected facility was not found.',
          });
        }

        facilityName =
          facilityName || facility.name;
      }

      const fullName =
        [worker.user.firstName, worker.user.lastName]
          .filter(Boolean)
          .join(' ')
          .trim() ||
        worker.user.email;

      const safeWorkerFileName =
        fullName
          .replace(/[^a-zA-Z0-9_-]+/g, '_')
          .replace(/^_+|_+$/g, '') ||
        'Worker';

      const dateLabel =
        new Date().toISOString().slice(0, 10);

      const zipName =
        `${safeWorkerFileName}_Documents_${dateLabel}.zip`;

      const packageStartedAt = Date.now();
      console.info('Worker document package started', {
        professionalId: worker.id,
        documentCount: selectedDocuments.length,
      });

      const loadedDocuments =
        await loadPackageDocuments(selectedDocuments);

      console.info('Worker document package files loaded', {
        professionalId: worker.id,
        requestedCount: selectedDocuments.length,
        loadedCount: loadedDocuments.length,
        elapsedMs: Date.now() - packageStartedAt,
      });

      let zipBuffer =
        await createZipBuffer(loadedDocuments);

      if (!zipBuffer.length) {
        return res.status(400).json({
          error:
            'The selected documents could not be added to the package.',
        });
      }

      // SES v1 SendRawEmail has a 10 MB total message limit after MIME/base64
      // encoding. Keep the raw ZIP conservatively below that. If the original
      // package is too large, automatically reduce scans and PDFs before
      // asking the admin to remove any documents.
      const MAX_ATTACHMENT_BYTES =
        6 * 1024 * 1024;
      const originalZipSizeBytes =
        zipBuffer.length;
      let packageOptimized =
        false;

      if (zipBuffer.length > MAX_ATTACHMENT_BYTES) {
        zipBuffer =
          await createZipBuffer(loadedDocuments, true);
        packageOptimized =
          zipBuffer.length < originalZipSizeBytes;
      }

      if (zipBuffer.length > MAX_ATTACHMENT_BYTES) {
        const documentSizes = loadedDocuments.map((loaded) => ({
          name: loaded.doc.name,
          sizeBytes: loaded.buffer.length,
        }));
        const largestDocuments =
          documentSizes
            .sort((a, b) => b.sizeBytes - a.sizeBytes)
            .slice(0, 3)
            .map((doc) => ({
              name: doc.name,
              sizeMB: Number((doc.sizeBytes / 1024 / 1024).toFixed(1)),
            }));

        return res.status(413).json({
          error:
            `The package is still too large after automatic document optimization. Please deselect one or more of the largest documents and try again. Largest: ${largestDocuments
              .map((doc) => `${doc.name} (${doc.sizeMB} MB)`)
              .join(', ')}.`,
          largestDocuments,
        });
      }

      const uploaded =
        await uploadBufferToCandidatePackageFolder({
          firstName: worker.user.firstName,
          lastName: worker.user.lastName,
          professionalId: worker.id,
          fileName: zipName,
          buffer: zipBuffer,
          mimeType: 'application/zip',
        });

      const destinationLabel =
        facilityName ||
        recipientEmailHeader;

      const subject =
        `${fullName} - Wezen Staffing Documents`;

      const facilityMessage =
        parsed.data.message?.trim() || null;

      const candidateContactHtml =
        parsed.data.includeCandidateContactInfo
          ? `
            <p><strong>Candidate contact information</strong><br />
            Email: ${escapeHtml(worker.user.email)}
            ${worker.user.phone ? `<br />Phone: ${escapeHtml(worker.user.phone)}` : ''}</p>
          `
          : '';

      const candidateContactText =
        parsed.data.includeCandidateContactInfo
          ? [
              'Candidate contact information',
              `Email: ${worker.user.email}`,
              worker.user.phone
                ? `Phone: ${worker.user.phone}`
                : '',
              '',
            ].filter(Boolean)
          : [];

      const facilityMessageHtml =
        facilityMessage
          ? `<p><strong>Message from Wezen Staffing</strong><br />${facilityMessage
              .split(/\r?\n/)
              .map((line) => escapeHtml(line))
              .join('<br />')}</p>`
          : '';

      const html = `
        <p>Hello,</p>

        <p>Wezen Staffing is providing the current document package for
        <strong>${escapeHtml(fullName)}</strong>.</p>

        ${
          facilityName
            ? `<p><strong>Facility:</strong> ${escapeHtml(facilityName)}</p>`
            : ''
        }

        ${facilityMessageHtml}

        ${candidateContactHtml}

        <p>The documents are included in the attached ZIP package.</p>

        ${packageOptimized
          ? '<p><small>The attached files were automatically optimized for email delivery while preserving readability.</small></p>'
          : ''}

        <p>If you need any additional documents or information, please contact Wezen Staffing.</p>

        <p>Thank you,<br />Wezen Staffing</p>
      `;

      const text = [
        'Hello,',
        '',
        `Wezen Staffing is providing the current document package for ${fullName}.`,
        facilityName
          ? `Facility: ${facilityName}`
          : '',
        '',
        ...(facilityMessage
          ? [
              'Message from Wezen Staffing',
              facilityMessage,
              '',
            ]
          : []),
        ...candidateContactText,
        'The documents are included in the attached ZIP package.',
        ...(packageOptimized
          ? ['The attached files were automatically optimized for email delivery while preserving readability.', '']
          : []),
        '',
        'If you need any additional documents or information, please contact Wezen Staffing.',
        '',
        'Thank you,',
        'Wezen Staffing',
      ]
        .filter(Boolean)
        .join('\n');

      await sendEmailWithAttachment({
        to: recipientEmailHeader,
        subject,
        html,
        text,
        attachment: {
          fileName: zipName,
          contentType: 'application/zip',
          buffer: zipBuffer,
        },
      });

      console.info('Worker document package email sent', {
        professionalId: worker.id,
        documentCount: loadedDocuments.length,
        zipSizeBytes: zipBuffer.length,
        packageOptimized,
        elapsedMs: Date.now() - packageStartedAt,
      });

      await createAdminAuditLog({
        actorUserId: req.authUser?.userId,
        action: 'WORKER_DOCUMENT_PACKAGE_SENT',
        entityType: 'ProfessionalProfile',
        entityId: worker.id,
        summary:
          `Document package for ${fullName} sent to ${destinationLabel}`,
        detailsJson: {
          recipientEmail:
            recipientEmailHeader,
          recipientEmails,
          facilityId:
            parsed.data.facilityId || null,
          facilityName,
          includeCandidateContactInfo:
            parsed.data.includeCandidateContactInfo,
          facilityMessage,
          packageOptimized,
          originalZipSizeBytes,
          documentIds:
            selectedDocuments.map((doc) => doc.id),
          documents:
            selectedDocuments.map((doc) => ({
              id: doc.id,
              name: doc.name,
              category: doc.category,
            })),
          zipName,
          zipSizeBytes: zipBuffer.length,
          oneDriveItemId: uploaded.itemId,
          oneDriveWebUrl: uploaded.webUrl,
          oneDriveFolder: uploaded.folderPath,
        },
      });

      return res.json({
        data: {
          ok: true,
          recipientEmail:
            recipientEmailHeader,
          recipientEmails,
          facilityName,
          includedCandidateContactInfo:
            parsed.data.includeCandidateContactInfo,
          includedMessage:
            Boolean(facilityMessage),
          packageOptimized,
          documentCount:
            selectedDocuments.length,
          zipName,
          zipSizeBytes: zipBuffer.length,
          oneDriveWebUrl:
            uploaded.webUrl,
        },
      });
    } catch (error) {
      console.error(
        'POST /api/admin/workers/:professionalId/documents/send-package error:',
        error
      );

      return res.status(500).json({
        error:
          'Failed to send worker document package',
      });
    }
  }
);

app.get('/api/admin/workers/:professionalId/documents/download-all', requireRole('INTERNAL_ADMIN'), async (req: AuthedRequest, res) => {
  try {
    const professionalId = String(req.params.professionalId || '');

    const worker = await prisma.professionalProfile.findUnique({
      where: { id: professionalId },
      include: {
        user: true,
        documents: {
          orderBy: [{ createdAt: 'desc' }],
        },
      },
    });

    if (!worker) {
      return res.status(404).json({ error: 'Worker not found' });
    }

    if (!worker.documents.length) {
      return res.status(404).json({ error: 'No documents found' });
    }

    const fullName =
      [worker.user.firstName, worker.user.lastName].filter(Boolean).join('_') ||
      worker.user.email ||
      'worker';

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${fullName}_documents.zip"`);

    const archive = archiver('zip', { zlib: { level: 9 } });

    archive.on('error', (err: Error) => {
      throw err;
    });

    archive.pipe(res);

    for (const doc of worker.documents) {
  try {
    if (doc.storageProvider === 'ONEDRIVE' && doc.oneDriveItemId) {
      const fileBuffer = await downloadOneDriveFileBuffer(doc.oneDriveItemId);
      archive.append(fileBuffer, { name: safeDownloadName(doc) });
      continue;
    }

    const filePath = getUploadsFilePathFromUrl(doc.fileUrl);

    console.log('ZIP document debug', {
      docId: doc.id,
      name: doc.name,
      fileUrl: doc.fileUrl,
      filePath,
      exists: fs.existsSync(filePath),
      storageProvider: doc.storageProvider,
      oneDriveItemId: doc.oneDriveItemId,
    });

    if (fs.existsSync(filePath)) {
      archive.file(filePath, { name: safeDownloadName(doc) });
    }
  } catch (docError) {
    console.error('Admin ZIP document failed:', {
      docId: doc.id,
      name: doc.name,
      error: docError,
    });
  }
}
await archive.finalize();
  } catch (error) {
    console.error('GET /api/admin/workers/:professionalId/documents/download-all error:', error);
    return res.status(500).json({ error: 'Failed to download all documents' });
  }
});
app.get('/api/admin/test-onedrive', requireRole('INTERNAL_ADMIN'), async (_req: AuthedRequest, res) => {
  try {
    const drive = await getOneDriveInfo();
    const rootChildren = await listOneDriveRootChildren();

    return res.json({
      ok: true,
      drive: {
        id: drive.id,
        driveType: drive.driveType,
        owner: drive.owner,
        webUrl: drive.webUrl,
      },
      rootChildrenCount: Array.isArray(rootChildren?.value) ? rootChildren.value.length : 0,
      rootChildren: Array.isArray(rootChildren?.value)
        ? rootChildren.value.map((item: any) => ({
            id: item.id,
            name: item.name,
            folder: Boolean(item.folder),
            file: Boolean(item.file),
          }))
        : [],
    });
  } catch (error) {
    console.error('GET /api/admin/test-onedrive error:', error);

    const message =
      error instanceof Error ? error.message : 'Failed to connect to OneDrive';

    return res.status(500).json({
      ok: false,
      error: message,
    });
  }
});


function parseShiftStartDateTime(shiftDate: Date, startTimeLabel: string) {
  const base = new Date(shiftDate);
  const label = String(startTimeLabel || '').trim();

  const match = label.match(/^(\d{1,2})(?::(\d{2}))?\s*(AM|PM)$/i);
  if (!match) {
    return base;
  }

  let hour = Number(match[1]);
  const minute = Number(match[2] || 0);
  const meridiem = match[3].toUpperCase();

  if (meridiem === 'PM' && hour !== 12) hour += 12;
  if (meridiem === 'AM' && hour === 12) hour = 0;

  base.setHours(hour, minute, 0, 0);
  return base;
}

app.post('/api/internal/jobs/send-shift-reminders', async (req, res) => {
  try {
    const authHeader = String(req.headers.authorization || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';

    if (!process.env.REMINDER_JOB_TOKEN || token !== process.env.REMINDER_JOB_TOKEN) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const now = new Date();

    const windowStart = new Date(now.getTime() + 11.75 * 60 * 60 * 1000);
    const windowEnd = new Date(now.getTime() + 12.25 * 60 * 60 * 1000);

    const approvedRequests = await prisma.shiftRequest.findMany({
      where: {
        status: 'APPROVED',
        reminderSentAt: null,
        shift: {
          status: {
            in: ['OPEN', 'FILLED'],
          },
          date: {
            gte: new Date(now.getTime() - 24 * 60 * 60 * 1000),
            lt: new Date(now.getTime() + 48 * 60 * 60 * 1000),
          },
        },
      },
      select: {
        id: true,
        professionalId: true,
        shift: {
          select: {
            facility: { select: { name: true } },
            role: true,
            shiftType: true,
            date: true,
            startTimeLabel: true,
            endTimeLabel: true,
          },
        },
      },
    });

    let sent = 0;

    for (const request of approvedRequests) {
      try {
        const shiftStart = parseShiftStartDateTime(
          request.shift.date,
          request.shift.startTimeLabel
        );

        if (shiftStart < windowStart || shiftStart >= windowEnd) {
          continue;
        }

        await sendWorkerShiftReminderEmail(request.id);

        await createWorkerNotification({
          professionalId: request.professionalId,
          type: 'GENERAL',
          title: 'Upcoming shift reminder',
          message: `Reminder: your ${request.shift.role} ${request.shift.shiftType} shift at ${request.shift.facility.name} starts in about 12 hours.`,
        });

        await prisma.shiftRequest.update({
          where: { id: request.id },
          data: { reminderSentAt: new Date() },
        });

        sent += 1;
      } catch (error) {
        console.error('Reminder send failed for request', request.id, error);
      }
    }

    return res.json({
      ok: true,
      windowStart,
      windowEnd,
      reminderCount: approvedRequests.length,
      sent,
    });
  } catch (error) {
    console.error('POST /api/internal/jobs/send-shift-reminders error:', error);
    return res.status(500).json({ error: 'Failed to send shift reminders' });
  }
});

async function autoCompleteShifts() {
  const now = new Date();

  const shifts = await prisma.shift.findMany({
    where: {
      status: 'FILLED',
      date: {
        lt: now,
      },
    },
  });

  for (const shift of shifts) {
    await prisma.shift.update({
      where: { id: shift.id },
      data: { status: 'COMPLETED' },
    });
  }

  console.log(`Auto-completed ${shifts.length} shifts`);
}

async function autoMarkUnfilledShifts() {
  const now = new Date();

  const shifts = await prisma.shift.findMany({
    where: {
      status: 'OPEN',
      date: {
        lt: now,
      },
    },
  });

  for (const shift of shifts) {
    await prisma.shift.update({
      where: { id: shift.id },
      data: { status: 'UNFILLED' },
    });
  }

  console.log(`Auto-marked ${shifts.length} shifts as UNFILLED`);
}

setInterval(() => {
  autoCompleteShifts().catch((error) => {
    console.error('autoCompleteShifts interval error:', error);
  });

  autoMarkUnfilledShifts().catch((error) => {
    console.error('autoMarkUnfilledShifts interval error:', error);
  });
}, 10 * 60 * 1000);

async function sendDocumentExpirationAlerts() {
  const now = new Date();
  const alertDays = [30, 14, 7];

  const windows = alertDays.map((days) => {
    const start = new Date(now);
    start.setDate(start.getDate() + days);
    start.setHours(0, 0, 0, 0);

    const end = new Date(start);
    end.setDate(end.getDate() + 1);

    return { days, start, end };
  });

  let checked = 0;
  let sent = 0;

  for (const window of windows) {
    const expiringDocs = await prisma.professionalDocument.findMany({
      where: {
        expiresAt: {
          gte: window.start,
          lt: window.end,
        },
        status: {
          in: ['PENDING', 'APPROVED'],
        },
      },
      include: {
        professional: {
          include: {
            user: true,
          },
        },
      },
      orderBy: [{ expiresAt: 'asc' }],
    });

    checked += expiringDocs.length;

    for (const doc of expiringDocs) {
      if (!doc.expiresAt) continue;

      const workerEmail = doc.professional.user.email;
      const workerName =
        `${doc.professional.user.firstName || ''} ${doc.professional.user.lastName || ''}`.trim() ||
        workerEmail ||
        'Professional';

      const recipients = [workerEmail, ADMIN_ALERT_EMAIL].filter(Boolean).join(',');

      if (!recipients) continue;

      try {
        await sendEmail({
          to: recipients,
          subject: `Document expires in ${window.days} days: ${doc.category}`,
          html: `
            <h2>Document expiration alert</h2>
            <p><strong>Alert:</strong> ${window.days} days before expiration</p>
            <p><strong>Professional:</strong> ${workerName}</p>
            <p><strong>Email:</strong> ${workerEmail || 'Not available'}</p>
            <p><strong>Document:</strong> ${doc.name}</p>
            <p><strong>Category:</strong> ${doc.category}</p>
            <p><strong>Status:</strong> ${doc.status}</p>
            <p><strong>Expiration Date:</strong> ${doc.expiresAt.toLocaleDateString()}</p>
            <p>Please upload and review an updated document before expiration.</p>
          `,
          text: [
            'Document expiration alert',
            `Alert: ${window.days} days before expiration`,
            `Professional: ${workerName}`,
            `Email: ${workerEmail || 'Not available'}`,
            `Document: ${doc.name}`,
            `Category: ${doc.category}`,
            `Status: ${doc.status}`,
            `Expiration Date: ${doc.expiresAt.toLocaleDateString()}`,
            'Please upload and review an updated document before expiration.',
          ].join('\n'),
        });

        sent += 1;
      } catch (error) {
        console.error('Document expiration email failed:', {
          documentId: doc.id,
          professionalId: doc.professionalId,
          alertDays: window.days,
          error,
        });
      }
    }
  }

  return {
    checked,
    sent,
    alertDays,
  };
}


async function autoMarkExpiredDocuments() {
  const now = new Date();

  const result = await prisma.professionalDocument.updateMany({
    where: {
      expiresAt: {
        lt: now,
      },
      status: {
        in: ['PENDING', 'APPROVED'],
      },
    },
    data: {
      status: 'EXPIRED',
    },
  });

  return {
    expiredCount: result.count,
  };
}

app.post('/api/internal/jobs/mark-expired-documents', async (req, res) => {
  try {
    const authHeader = String(req.headers.authorization || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';

    if (!process.env.REMINDER_JOB_TOKEN || token !== process.env.REMINDER_JOB_TOKEN) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const result = await autoMarkExpiredDocuments();

    return res.json({
      ok: true,
      ...result,
    });
  } catch (error) {
    console.error('POST /api/internal/jobs/mark-expired-documents error:', error);
    return res.status(500).json({ error: 'Failed to mark expired documents' });
  }
});

app.post('/api/internal/jobs/send-document-expiration-alerts', async (req, res) => {
  try {
    const authHeader = String(req.headers.authorization || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';

    if (!process.env.REMINDER_JOB_TOKEN || token !== process.env.REMINDER_JOB_TOKEN) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const result = await sendDocumentExpirationAlerts();

    return res.json({
      ok: true,
      ...result,
    });
  } catch (error) {
    console.error('POST /api/internal/jobs/send-document-expiration-alerts error:', error);
    return res.status(500).json({ error: 'Failed to send document expiration alerts' });
  }
});

app.listen(port, () => {
  console.log(`staffing-api listening on http://localhost:${port}`);
});
