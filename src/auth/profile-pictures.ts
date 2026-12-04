import { randomBytes } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';

// Suite spec 0021, AC-4 to AC-6: the files behind `users.profile_picture`. main.ts serves the
// same folder at /uploads/.

const PREFIX = '/uploads/profiles/';
const folder = () => path.resolve('uploads', 'profiles');

/** The file ending for an image, read from its first bytes; null when it isn't one we take. */
export function imageEnding(
  file: Buffer,
): '.png' | '.jpg' | '.gif' | '.webp' | null {
  const ascii = (start: number, end: number) =>
    file.toString('latin1', start, end);
  if (ascii(0, 8) === '\x89PNG\r\n\x1a\n') return '.png';
  if (ascii(0, 3) === '\xff\xd8\xff') return '.jpg';
  if (['GIF87a', 'GIF89a'].includes(ascii(0, 6))) return '.gif';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return '.webp';
  return null;
}

/** Writes a new file and answers its stored address. A new name each time, since browsers cache it. */
export async function savePicture(
  userId: string,
  ending: string,
  file: Buffer,
): Promise<string> {
  const name = `${userId}-${randomBytes(4).toString('hex')}${ending}`;
  await fs.mkdir(folder(), { recursive: true });
  await fs.writeFile(path.join(folder(), name), file);
  return `${PREFIX}${name}`;
}

/** Deletes one stored picture. Only a bare file name in the folder, and only this person's. */
export async function deletePicture(
  userId: string,
  stored: string | null,
): Promise<void> {
  if (!stored?.startsWith(PREFIX)) return;
  const name = stored.slice(PREFIX.length);
  if (name !== path.basename(name) || !name.startsWith(userId)) return;
  await fs.rm(path.join(folder(), name), { force: true });
}

/** Deletes every file of one person (erasure), older leftovers included. */
export async function deleteAllPictures(userId: string): Promise<void> {
  let names: string[];
  try {
    names = await fs.readdir(folder());
  } catch (error) {
    // No folder yet: nobody has uploaded a picture
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const name of names.filter((n) => n.startsWith(userId))) {
    await fs.rm(path.join(folder(), name), { force: true });
  }
}
