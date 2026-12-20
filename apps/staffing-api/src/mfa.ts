import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'crypto';
import jwt from 'jsonwebtoken';
import QRCode from 'qrcode';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function secretKey(): Buffer {
  const source = process.env.MFA_ENCRYPTION_KEY || process.env.JWT_SECRET;
  if (!source) throw new Error('MFA_ENCRYPTION_KEY or JWT_SECRET is not configured');
  return createHash('sha256').update(source).digest();
}
function base32Encode(buffer: Buffer): string {
  let bits = '';
  for (const byte of buffer) bits += byte.toString(2).padStart(8, '0');

  let output = '';
  for (let index = 0; index < bits.length; index += 5) {
    const chunk = bits.slice(index, index + 5).padEnd(5, '0');
    output += BASE32_ALPHABET[Number.parseInt(chunk, 2)];
  }
  return output;
}

function base32Decode(value: string): Buffer {
  let bits = '';
  for (const character of value.replace(/=+$/g, '').toUpperCase()) {
    const index = BASE32_ALPHABET.indexOf(character);
    if (index < 0) throw new Error('Invalid base32 secret');
    bits += index.toString(2).padStart(5, '0');
  }

  const bytes: number[] = [];
  for (let index = 0; index + 8 <= bits.length; index += 8) {
    bytes.push(Number.parseInt(bits.slice(index, index + 8), 2));
  }
  return Buffer.from(bytes);
}

function totpAt(secret: string, counter: number): string {
  const counterBuffer = Buffer.alloc(8);
  counterBuffer.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac('sha1', base32Decode(secret))
    .update(counterBuffer)
    .digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  return String(binary % 1_000_000).padStart(6, '0');
}

export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

export function verifyTotp(secret: string, input: string): boolean {
  const code = String(input || '').replace(/\D/g, '');
  if (code.length !== 6) return false;
  const counter = Math.floor(Date.now() / 30_000);

  for (const offset of [-1, 0, 1]) {
    const expected = Buffer.from(totpAt(secret, counter + offset));
    const provided = Buffer.from(code);
    if (expected.length === provided.length && timingSafeEqual(expected, provided)) {
      return true;
    }
  }
  return false;
}

export function encryptTotpSecret(secret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', secretKey(), iv);
  const encrypted = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return [
    'v1',
    iv.toString('base64url'),
    cipher.getAuthTag().toString('base64url'),
    encrypted.toString('base64url'),
  ].join('.');
}

export function decryptTotpSecret(value: string): string {
  const [version, ivValue, tagValue, encryptedValue] = value.split('.');
  if (version !== 'v1' || !ivValue || !tagValue || !encryptedValue) {
    throw new Error('Invalid encrypted TOTP secret');
  }
  const decipher = createDecipheriv(
    'aes-256-gcm',
    secretKey(),
    Buffer.from(ivValue, 'base64url')
  );
  decipher.setAuthTag(Buffer.from(tagValue, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(encryptedValue, 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}

function normalizeRecoveryCode(value: string): string {
  return value.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
}

export function hashRecoveryCode(value: string): string {
  return createHmac('sha256', secretKey())
    .update(normalizeRecoveryCode(value))
    .digest('hex');
}

export function generateRecoveryCodes(count = 10): string[] {
  return Array.from({ length: count }, () => {
    const value = randomBytes(5).toString('hex').toUpperCase();
    return `${value.slice(0, 5)}-${value.slice(5)}`;
  });
}

export function findRecoveryCodeHash(
  hashes: string[],
  input: string
): string | null {
  const candidate = hashRecoveryCode(input);
  return hashes.find((hash) => {
    const expected = Buffer.from(hash);
    const supplied = Buffer.from(candidate);
    return expected.length === supplied.length && timingSafeEqual(expected, supplied);
  }) || null;
}

export function createOtpAuthUri(email: string, secret: string): string {
  const issuer = 'Wezen Staffing';
  return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(email)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

export async function createQrDataUrl(uri: string): Promise<string> {
  return QRCode.toDataURL(uri, {
    errorCorrectionLevel: 'M',
    margin: 1,
    width: 240,
  });
}

type MfaChallenge = {
  purpose: 'mfa';
  microsoftIdentityId?: string;
  microsoftIdentityVersion?: string;
  returnTo?: string;
  userId: string;
  role: string;
  setup: boolean;
};

function jwtSecret(): string {
  const value = process.env.JWT_SECRET;
  if (!value) throw new Error('JWT_SECRET is not configured');
  return value;
}

export function signMfaChallenge(payload: Omit<MfaChallenge, 'purpose'>): string {
  return jwt.sign({ ...payload, purpose: 'mfa' }, jwtSecret(), { expiresIn: '10m' });
}

export function verifyMfaChallenge(token: string): MfaChallenge | null {
  try {
    const payload = jwt.verify(token, jwtSecret()) as MfaChallenge;
    if (
      payload.purpose !== 'mfa' ||
      !payload.userId ||
      !payload.role ||
      typeof payload.setup !== 'boolean'
    ) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}
