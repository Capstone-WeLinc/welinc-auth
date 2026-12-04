import { ApiProperty } from '@nestjs/swagger';
import { SystemType } from '@prisma/client';
import { OPEN_JOB_STATUSES, type OpenJobStatus } from './vrms-open-work.client';
import type { OpenWorkStatus } from './open-work.service';

/** One repair job the person holds (suite spec 0021, AC-8). */
export class OpenJobResponse {
  @ApiProperty({
    format: 'uuid',
    description: "The VRMS ticket's id, for the link",
  })
  id!: string;

  @ApiProperty({ example: 'REP-20261127-0007' })
  number!: string;

  @ApiProperty({ example: 'NAB 1234' })
  plate!: string;

  @ApiProperty({ enum: OPEN_JOB_STATUSES, enumName: 'OpenJobStatus' })
  status!: OpenJobStatus;
}

export class OpenWorkSystemResponse {
  @ApiProperty({ enum: SystemType, enumName: 'SystemType' })
  system!: SystemType;

  @ApiProperty({
    enum: ['CHECKED', 'UNAVAILABLE', 'NOT_CHECKED'],
    description:
      'CHECKED: the system answered. UNAVAILABLE: it did not answer in time, or answered an error. NOT_CHECKED: the system has no open work route (VMMS, BMS).',
  })
  status!: OpenWorkStatus;

  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'Null unless CHECKED',
  })
  total!: number | null;

  @ApiProperty({
    type: OpenJobResponse,
    isArray: true,
    nullable: true,
    description: 'Oldest first; null unless CHECKED',
  })
  jobs!: OpenJobResponse[] | null;

  @ApiProperty({
    description:
      'The caller may open a job in that system (a live VRMS role that opens the web app and holds ticket.view or ticket.view_all)',
  })
  canOpen!: boolean;
}

export class OpenWorkResponse {
  @ApiProperty({
    type: OpenWorkSystemResponse,
    isArray: true,
    description:
      'One entry per system the person holds any live role in, whatever `system` says',
  })
  systems!: OpenWorkSystemResponse[];
}
