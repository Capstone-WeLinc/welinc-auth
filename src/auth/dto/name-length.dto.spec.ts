import { describe, it, expect } from '@jest/globals';
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { CreateUserDto } from './create-user.dto';
import { UpdateProfileDto } from './update-profile.dto';
import { UpdateUserDto } from './update-user.dto';

// A name or contact over the 100 character column is a 400 with a plain message, not a 500; spaces
// alone are an empty name.

/** The same options `main.ts` gives the app's global pipe. */
const pipe = new ValidationPipe({
  forbidNonWhitelisted: true,
  transform: true,
  whitelist: true,
});
const profile = (body: unknown) =>
  pipe.transform(body, { type: 'body', metatype: UpdateProfileDto });
const update = (body: unknown) =>
  pipe.transform(body, { type: 'body', metatype: UpdateUserDto });
const create = (body: unknown) =>
  pipe.transform(body, { type: 'body', metatype: CreateUserDto });

const long = 'a'.repeat(101);

describe('name and contact length', () => {
  it('trims, and accepts exactly 100 characters', async () => {
    await expect(profile({ name: `  ${'a'.repeat(100)} ` })).resolves.toEqual({
      name: 'a'.repeat(100),
    });
  });

  it('refuses a name over 100 characters with a plain message', async () => {
    for (const run of [
      () => profile({ name: long }),
      () => update({ name: long }),
      () =>
        create({
          name: long,
          email: 'a@welinc.com',
          roleAssignments: [{ system: 'VMMS', role: 'ADMIN' }],
        }),
    ]) {
      await expect(run()).rejects.toMatchObject({
        response: { message: ['Name must be 100 characters or fewer'] },
      });
    }
  });

  it('refuses a contact over 100 characters, and still lets it be cleared', async () => {
    await expect(profile({ contact: long })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(profile({ contact: '' })).resolves.toEqual({ contact: '' });
  });

  it('refuses a name of only spaces', async () => {
    await expect(profile({ name: '   ' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(update({ name: '   ' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });
});
