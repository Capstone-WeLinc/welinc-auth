import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { BadRequestException } from '@nestjs/common';
import * as fs from 'fs/promises';
import { tmpdir } from 'os';
import * as path from 'path';
import { AuthService } from './auth.service';
import { deleteAllPictures, imageEnding } from './profile-pictures';

// covers: suite spec 0021, AC-3 to AC-6. Real files in a temporary folder.

const ID = '6f1c2a3b-4d5e-4f60-8a71-92b3c4d5e6f7';
const OTHER = '7a1c2a3b-4d5e-4f60-8a71-92b3c4d5e6f7';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);

const start = process.cwd();
let dir: string;
let folder: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(tmpdir(), 'pictures-'));
  process.chdir(dir);
  folder = path.join(dir, 'uploads', 'profiles');
  await fs.mkdir(folder, { recursive: true });
});
afterEach(async () => {
  process.chdir(start);
  await fs.rm(dir, { recursive: true, force: true });
});

const files = async () => (await fs.readdir(folder)).sort();
const upload = (buffer: Buffer, originalname = 'me.jpg') => ({
  originalname,
  buffer,
  size: buffer.length,
  mimetype: 'image/jpeg',
});

function build(profilePicture: string | null = null) {
  const row = { id: ID, profilePicture, roles: [], lockedAt: null };
  const recorded: unknown[] = [];
  const state = { failSave: false };
  const db = {
    $queryRaw: () => Promise.resolve([{ id: ID }]),
    $executeRaw: () => Promise.resolve(1),
    $transaction: (run: (tx: unknown) => unknown) => run(db),
    user: {
      findFirst: () => Promise.resolve({ ...row }),
      update: ({ data }: { data: { profilePicture: string | null } }) => {
        if (state.failSave) return Promise.reject(new Error('database down'));
        Object.assign(row, data);
        return Promise.resolve({ ...row });
      },
    },
  };
  const events = { record: (_: unknown, e: unknown) => recorded.push(e) };
  // Only the database and the events are used by the picture methods
  const service = Object.create(AuthService.prototype) as AuthService;
  Object.assign(service, {
    prisma: db,
    events,
    mapManagedUser: (u: unknown) => u,
  });
  return { service, row, recorded, state };
}

describe('imageEnding', () => {
  it('reads the four types from their first bytes', () => {
    expect(imageEnding(PNG)).toBe('.png');
    expect(imageEnding(JPEG)).toBe('.jpg');
    expect(imageEnding(Buffer.from('GIF89a..'))).toBe('.gif');
    expect(imageEnding(Buffer.from('RIFF0000WEBPVP8 '))).toBe('.webp');
  });

  it('refuses anything else', () => {
    expect(imageEnding(Buffer.from('<svg></svg>'))).toBeNull();
    expect(imageEnding(Buffer.from('RIFF0000WAVE'))).toBeNull();
    expect(imageEnding(Buffer.alloc(0))).toBeNull();
  });
});

describe('a profile picture', () => {
  it('takes its ending from the file, gets a new name each time, and replaces the old file', async () => {
    const { service, row, recorded } = build(`/uploads/profiles/${ID}.jpg`);
    await fs.writeFile(path.join(folder, `${ID}.jpg`), 'old');

    await service.uploadProfilePicture(ID, upload(PNG, 'me.jpg'));
    const first = row.profilePicture;
    expect(first).toMatch(
      new RegExp(`^/uploads/profiles/${ID}-[0-9a-f]{8}\\.png$`),
    );
    await service.uploadProfilePicture(ID, upload(PNG, 'me.jpg'));
    expect(row.profilePicture).not.toBe(first);
    expect(await files()).toEqual([path.basename(row.profilePicture!)]);
    expect(recorded).toHaveLength(2);
  });

  it('answers 400 for a file that only has an image name', async () => {
    const { service } = build();
    await expect(
      service.uploadProfilePicture(ID, upload(Buffer.from('hello'), 'me.png')),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(await files()).toEqual([]);
  });

  it('keeps the old picture when the save fails', async () => {
    const { service, row, state } = build(`/uploads/profiles/${ID}.jpg`);
    await fs.writeFile(path.join(folder, `${ID}.jpg`), 'old');
    state.failSave = true;
    await expect(
      service.uploadProfilePicture(ID, upload(JPEG)),
    ).rejects.toThrow('database down');
    expect(row.profilePicture).toBe(`/uploads/profiles/${ID}.jpg`);
    expect(await files()).toEqual([`${ID}.jpg`]);
  });

  it('is removed with its file, and removing it again changes nothing', async () => {
    const { service, row, recorded } = build();
    await service.uploadProfilePicture(ID, upload(JPEG));
    await service.removeProfilePicture(ID);
    await service.removeProfilePicture(ID);
    expect(row.profilePicture).toBeNull();
    expect(await files()).toEqual([]);
    expect(recorded).toHaveLength(2);
  });

  it('erasure deletes every file of that person and nobody else', async () => {
    for (const name of [`${ID}.jpg`, `${ID}-0a1b2c3d.png`, `${OTHER}.jpg`]) {
      await fs.writeFile(path.join(folder, name), 'x');
    }
    await deleteAllPictures(ID);
    expect(await files()).toEqual([`${OTHER}.jpg`]);
  });

  it('erasure is fine when nobody ever uploaded a picture', async () => {
    await fs.rm(folder, { recursive: true });
    await expect(deleteAllPictures(ID)).resolves.toBeUndefined();
  });
});
