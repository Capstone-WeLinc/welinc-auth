import type { ConfigService } from '@nestjs/config';
import type { Env } from '../../config/env';
import type { TokenService } from '../tokens/token.service';
import {
  parseOpenWork,
  VRMS_CALL_TIMEOUT_MS,
  VrmsOpenWorkClient,
  vrmsOrigin,
} from './vrms-open-work.client';

// covers: suite spec 0021 AC-7 (3 second limit), AC-9 (failures become UNAVAILABLE), the address rule

const JOB = {
  id: 't1',
  number: 'REP-20261120-0002',
  plate: 'NAB 1234',
  status: 'ON_HOLD',
};

function setup(vrmsApiUrl?: string) {
  const signServiceToken = jest
    .fn()
    .mockResolvedValue({ token: 'svc', jti: 'j', expiresIn: 300 });
  const values: Record<string, string | undefined> = {
    VRMS_API_URL: vrmsApiUrl,
    AUTH_ISSUER: 'https://api.example.test/auth',
  };
  const config = { get: (key: string) => values[key] };
  const client = new VrmsOpenWorkClient(
    { signServiceToken } as unknown as TokenService,
    config as unknown as ConfigService<Env, true>,
  );
  return { client, signServiceToken };
}

const answer = (status: number, body: unknown) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  }) as Response;

describe('vrmsOrigin', () => {
  it('uses VRMS_API_URL when set, without a trailing slash', () => {
    expect(
      vrmsOrigin('http://vrms-backend:3002/', 'http://localhost:3000/auth'),
    ).toBe('http://vrms-backend:3002');
  });

  it('falls back to the issuer without its /auth', () => {
    expect(vrmsOrigin(undefined, 'https://staging-api.welinc.app/auth')).toBe(
      'https://staging-api.welinc.app',
    );
    expect(vrmsOrigin(undefined, 'https://staging-api.welinc.app/auth/')).toBe(
      'https://staging-api.welinc.app',
    );
  });
});

describe('parseOpenWork', () => {
  it('accepts the agreed shape', () => {
    expect(parseOpenWork({ total: 1, jobs: [JOB] })).toEqual({
      total: 1,
      jobs: [JOB],
    });
    expect(parseOpenWork({ total: 0, jobs: [] })).toEqual({
      total: 0,
      jobs: [],
    });
  });

  it.each([
    ['no body', null],
    ['a text body', 'ok'],
    ['a missing total', { jobs: [] }],
    ['a negative total', { total: -1, jobs: [] }],
    ['jobs not a list', { total: 0, jobs: {} }],
    [
      'a job with an unknown status',
      { total: 1, jobs: [{ ...JOB, status: 'CLOSED' }] },
    ],
    ['a job with no plate', { total: 1, jobs: [{ ...JOB, plate: '' }] }],
  ])('refuses %s', (_label, body) => {
    expect(parseOpenWork(body)).toBeNull();
  });
});

describe('VrmsOpenWorkClient.openWork', () => {
  const fetchSpy = jest.spyOn(global, 'fetch');
  afterEach(() => fetchSpy.mockReset());
  afterAll(() => fetchSpy.mockRestore());

  it("calls VRMS with welinc-auth's own service token and a 3 second limit", async () => {
    const { client, signServiceToken } = setup('http://vrms-backend:3002');
    const timeout = jest.spyOn(AbortSignal, 'timeout');
    fetchSpy.mockResolvedValue(answer(200, { total: 1, jobs: [JOB] }));

    await expect(client.openWork('u1')).resolves.toEqual({
      status: 'CHECKED',
      total: 1,
      jobs: [JOB],
    });
    expect(signServiceToken).toHaveBeenCalledWith({
      clientId: 'auth',
      aud: 'VRMS',
      scopes: ['work.open.read'],
    });
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe(
      'http://vrms-backend:3002/vrms/integrations/auth/people/u1/open-work',
    );
    expect((init?.headers as Record<string, string>).authorization).toBe(
      'Bearer svc',
    );
    expect(timeout).toHaveBeenCalledWith(VRMS_CALL_TIMEOUT_MS);
    expect(VRMS_CALL_TIMEOUT_MS).toBe(3000);
    timeout.mockRestore();
  });

  it('goes through the gateway when VRMS_API_URL is unset', async () => {
    const { client } = setup();
    fetchSpy.mockResolvedValue(answer(200, { total: 0, jobs: [] }));
    await client.openWork('u1');
    expect(fetchSpy.mock.calls[0][0]).toBe(
      'https://api.example.test/vrms/integrations/auth/people/u1/open-work',
    );
  });

  it.each([
    [
      'an error answer',
      () => Promise.resolve(answer(503, { message: 'down' })),
    ],
    [
      'a malformed answer',
      () => Promise.resolve(answer(200, { total: 'two' })),
    ],
    [
      'a timeout',
      () => Promise.reject(new DOMException('timed out', 'TimeoutError')),
    ],
    ['a network failure', () => Promise.reject(new TypeError('fetch failed'))],
  ])('answers UNAVAILABLE on %s, never throwing', async (_label, outcome) => {
    const { client } = setup('http://vrms-backend:3002');
    fetchSpy.mockImplementation(outcome);
    await expect(client.openWork('u1')).resolves.toEqual({
      status: 'UNAVAILABLE',
    });
  });

  it('answers UNAVAILABLE when signing the token fails', async () => {
    const { client, signServiceToken } = setup('http://vrms-backend:3002');
    signServiceToken.mockRejectedValue(new Error('no key'));
    await expect(client.openWork('u1')).resolves.toEqual({
      status: 'UNAVAILABLE',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
