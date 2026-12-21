import { Transform } from 'class-transformer';

/** Trims a string body field before it is validated, so spaces alone count as empty. */
export const Trim = () =>
  Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  );
