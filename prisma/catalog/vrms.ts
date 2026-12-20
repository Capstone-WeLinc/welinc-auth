import type { SystemDefinition } from '../../src/auth/roles/catalog.types';

/** One cell default per VRMS role, in role order. */
function defaults(admin: boolean, chief: boolean, mechanic: boolean) {
  return { ADMIN: admin, CHIEF_MECHANIC: chief, MECHANIC: mechanic };
}

// VRMS roles (spec 0004). Order is display order and power order; never change a code once
// synced, add a new one instead.
export const vrms: SystemDefinition = {
  system: 'VRMS',
  name: 'Vehicle Repair Management System',
  description: 'Repair tickets, mechanics and workshop work',
  maxRolesPerUser: 1,
  roles: [
    {
      code: 'ADMIN',
      name: 'Admin',
      description: 'Manages VRMS users, settings and every ticket',
      isSystemAdmin: true,
      ceiling: 'locked',
    },
    {
      code: 'CHIEF_MECHANIC',
      name: 'Chief Mechanic',
      description: 'Assigns work and verifies finished repairs',
      ceiling: 'level',
    },
    {
      code: 'MECHANIC',
      name: 'Mechanic',
      description: 'Works the repair tickets assigned to them',
      ceiling: 'defaults',
    },
  ],
  // Spec 0013, AC-25: moved from backend-vrms's catalog.ts, minus users.manage and
  // permissions.manage (account and matrix editing live in welinc-auth now). VRMS keeps the
  // keys, modules and CASL rules; a key VRMS adds must be added here too, Admin on and the
  // other roles off unless its spec says otherwise. Never rename a synced key.
  // Tickets is split into subgroups, each with its own switch on the Roles page, so one press never
  // hands out the override, unlock and approval powers along with daily work. A new Tickets key
  // needs a subgroup, next to the others of that subgroup.
  permissions: [
    {
      key: 'ticket.view',
      label: 'See tickets assigned to you',
      group: 'Tickets',
      subgroup: 'Daily work',
      description: 'Open and list the repair tickets you are assigned to.',
      defaults: defaults(true, true, true),
    },
    {
      // Suite spec 0018 child 0002, AC-33: the VRMS mechanic roster is everyone holding this
      key: 'ticket.assignable',
      label: 'Can be assigned tickets',
      group: 'Tickets',
      subgroup: 'Daily work',
      description:
        'Shows up in the mechanic list, so tickets can be assigned to you.',
      defaults: defaults(false, true, true),
    },
    {
      key: 'ticket.work',
      label: 'Work your assigned tickets (status, steps, knowledge link)',
      group: 'Tickets',
      subgroup: 'Daily work',
      description:
        'Start work and send for verification, tick steps and link known fixes on your own tickets.',
      defaults: defaults(false, true, true),
    },
    {
      key: 'ticket.checklist.edit',
      label: 'Edit ticket checklists',
      group: 'Tickets',
      subgroup: 'Daily work',
      description:
        "Add, reword, remove and reorder the steps on a ticket's issues. Without See every ticket, only on tickets assigned to you.",
      defaults: defaults(true, true, true),
    },
    {
      key: 'ticket.files.add',
      label: 'Add vehicle photos and proof',
      group: 'Tickets',
      subgroup: 'Daily work',
      description:
        'Add vehicle photos and proof of completion on the tickets you can see.',
      defaults: defaults(true, true, true),
    },
    {
      key: 'ai.use',
      label: 'Use AI diagnosis',
      group: 'Tickets',
      subgroup: 'Daily work',
      description: 'Run AI diagnoses on tickets you can read, and rate them.',
      defaults: defaults(true, true, true),
    },
    {
      key: 'ticket.view_all',
      label: 'See every ticket',
      group: 'Tickets',
      subgroup: 'Assigning and planning',
      description: 'Open and list every repair ticket, whoever is assigned.',
      defaults: defaults(true, true, false),
    },
    {
      key: 'ticket.create',
      label: 'Create tickets and pick mechanics',
      group: 'Tickets',
      subgroup: 'Assigning and planning',
      description: 'Open new repair tickets and assign mechanics to them.',
      defaults: defaults(true, false, false),
    },
    {
      key: 'ticket.edit',
      label: 'Edit ticket details and issues',
      group: 'Tickets',
      subgroup: 'Assigning and planning',
      description:
        'Fix the driver, odometer, priority and account of a ticket, and add, reword or remove its issues.',
      defaults: defaults(true, false, false),
    },
    {
      key: 'ticket.assign',
      label: 'Assign mechanics',
      group: 'Tickets',
      subgroup: 'Assigning and planning',
      description:
        'Add, remove or swap the in house mechanics on any open ticket, and move a ticket to another garage.',
      defaults: defaults(true, true, false),
    },
    {
      // VRMS spec 0030, AC-8: Admin and Chief Mechanic on by default
      key: 'ticket.due_date.edit',
      label: 'Change due dates',
      group: 'Tickets',
      subgroup: 'Assigning and planning',
      description:
        "Set a ticket's due date by hand, or put it back to the automatic date.",
      defaults: defaults(true, true, false),
    },
    {
      // VRMS spec 0029, AC-11. VRMS spec 0046: Chiefs answer for their own garages
      key: 'integration.respond',
      label: 'Answer other systems',
      group: 'Tickets',
      subgroup: 'Assigning and planning',
      description:
        'Accept or reject VMMMS referrals and answer BMS expedite requests for your garages, and retry failed deliveries (every garage only).',
      defaults: defaults(true, true, false),
    },
    {
      key: 'ticket.costs.view',
      label: 'See costs',
      group: 'Tickets',
      subgroup: 'Costs and documents',
      description:
        'See parts, labor and total costs on tickets and in history.',
      defaults: defaults(true, true, false),
    },
    {
      key: 'ticket.costs.edit',
      label: 'Encode costs',
      group: 'Tickets',
      subgroup: 'Costs and documents',
      description: 'Enter or change the costs of a ticket.',
      defaults: defaults(true, true, false),
    },
    {
      key: 'ticket.documents.add',
      label: 'Add receipts and other documents',
      group: 'Tickets',
      subgroup: 'Costs and documents',
      description:
        'Add receipts and other documents on the tickets you can see. Needs See costs too.',
      defaults: defaults(true, true, false),
    },
    {
      // VRMS spec 0038, AC-2: Admin and Chief Mechanic on by default
      key: 'ticket.outsource',
      label: 'Handle outside shop jobs',
      group: 'Tickets',
      subgroup: 'Outside shops',
      description:
        'Send a ticket to an outside shop, and bring it back in house.',
      defaults: defaults(true, true, false),
    },
    {
      // VRMS spec 0038, AC-2 and AC-3: Admin and Chief Mechanic on by default
      key: 'ticket.outsource.costs',
      label: 'See and enter shop job money',
      group: 'Tickets',
      subgroup: 'Outside shops',
      description:
        "See an outside shop job's authorized amount, final cost and receipts, set the authorized amount when sending, and close shop jobs.",
      defaults: defaults(true, true, false),
    },
    {
      key: 'ticket.verify',
      label: 'Verify or send back finished work',
      group: 'Tickets',
      subgroup: 'Checking work',
      description:
        'Close a ticket that is waiting for verification, or send it back with a comment. Never on a ticket you are assigned to.',
      defaults: defaults(true, true, false),
    },
    {
      // VRMS spec 0049, AC-8: Admin and Chief Mechanic on by default (spec 0015's decision)
      key: 'ticket.hold.approve',
      label: 'Confirm or reject holds',
      group: 'Tickets',
      subgroup: 'Checking work',
      description:
        'Confirm or reject a ticket put on hold, and put tickets on hold or resume them yourself. Never a hold you placed.',
      defaults: defaults(true, true, false),
    },
    {
      // VRMS spec 0039, AC-27: never the holder's own entries; VRMS checks that
      key: 'ticket.time.manage',
      label: "Fix other people's time entries",
      group: 'Tickets',
      subgroup: 'Checking work',
      description:
        'Stop, change, add or remove another person’s time on a ticket, with a reason.',
      defaults: defaults(true, true, false),
    },
    {
      key: 'ticket.files.remove_any',
      label: 'Remove anyone’s files',
      group: 'Tickets',
      subgroup: 'Checking work',
      description:
        'Remove photos, proof and documents that someone else added, on the tickets you can see.',
      defaults: defaults(true, true, false),
      lockedRoles: ['MECHANIC'],
    },
    {
      // VRMS spec 0038, AC-2: Admin only by default
      key: 'ticket.outsource.approve',
      label: 'Approve outside shop costs',
      group: 'Tickets',
      subgroup: 'Overrides and approvals',
      description:
        'Approve or return an outside shop job whose cost needs approval. Never one you closed yourself.',
      defaults: defaults(true, false, false),
    },
    {
      key: 'ticket.administer',
      label: 'Cancel tickets and make work moves on any ticket',
      group: 'Tickets',
      subgroup: 'Overrides and approvals',
      description:
        'Cancel any open ticket, start work and send for verification on any ticket, and change its steps and known fixes.',
      defaults: defaults(true, false, false),
    },
    {
      key: 'ticket.unlock',
      label: 'Unlock closed tickets',
      group: 'Tickets',
      subgroup: 'Overrides and approvals',
      description: 'Reopen a closed or cancelled ticket for corrections.',
      defaults: defaults(true, false, false),
    },
    {
      // VRMS spec 0033, AC-1: Admin on, Chief Mechanic and Mechanic off by default
      key: 'ticket.status.override',
      label: 'Override ticket status',
      group: 'Tickets',
      subgroup: 'Overrides and approvals',
      description:
        "Put a ticket into any status, with a reason, when the normal steps can't fix a mistake.",
      defaults: defaults(true, false, false),
    },
    {
      // VRMS spec 0052, AC-28: the only way to remove a photo from the VMMS inspection
      key: 'ticket.files.remove_vmms',
      label: 'Remove photos from VMMMS',
      group: 'Tickets',
      subgroup: 'Overrides and approvals',
      description: 'Remove a photo from the VMMMS inspection, with a reason.',
      defaults: defaults(true, false, false),
      lockedRoles: ['MECHANIC'],
    },
    {
      key: 'audit.view',
      label: 'See the audit log',
      group: 'Records',
      description: 'Read the audit timeline of every ticket.',
      defaults: defaults(true, false, false),
      adminOnly: true,
    },
    {
      key: 'analytics.view',
      label: 'See the Analytics page',
      group: 'Records',
      description: 'Open the analytics dashboards and AI insights.',
      defaults: defaults(true, true, false),
    },
    {
      key: 'reports.view',
      label: 'Open Reports',
      group: 'Records',
      description:
        'Open the Reports page, preview the ready made reports, save them and subscribe.',
      defaults: defaults(true, true, false),
    },
    {
      key: 'reports.export',
      label: 'Download report files',
      group: 'Records',
      description: 'Export a report as CSV, Excel or PDF.',
      defaults: defaults(true, true, false),
    },
    {
      key: 'reports.manage',
      label: "Manage other people's shared reports",
      group: 'Records',
      description:
        'Rename, edit, unshare or delete saved reports that others shared.',
      defaults: defaults(true, false, false),
    },
    {
      // VRMS spec 0039, AC-32: the hours columns of the Mechanic workload report
      key: 'reports.labour.view',
      label: 'See the labour report',
      group: 'Records',
      description:
        'See each mechanic’s logged hours and efficiency against the usual times.',
      defaults: defaults(true, true, false),
    },
    {
      key: 'config.read',
      label: 'Read garages, vehicles, drivers and mechanics',
      group: 'Records',
      description: 'Read the garage, vehicle, driver and mechanic lists.',
      defaults: defaults(true, true, true),
    },
    {
      key: 'mechanics.view',
      label: "See the team's workload",
      group: 'Records',
      description:
        'See the Team section on the dashboard: who holds which tickets, and their open tickets.',
      defaults: defaults(true, true, false),
    },
    {
      key: 'vehicle.manage',
      label: 'Manage vehicles',
      group: 'Records',
      description: 'Set a vehicle type on each truck in Settings.',
      defaults: defaults(true, false, false),
    },
    {
      key: 'knowledge.view',
      label: 'Read the fix library',
      group: 'Knowledge',
      description: 'Read the active entries of the fix library.',
      defaults: defaults(true, true, true),
    },
    {
      key: 'knowledge.suggest',
      label: 'Suggest a fix library entry',
      group: 'Knowledge',
      description: 'Send a suggestion for a new or changed entry.',
      defaults: defaults(true, true, true),
    },
    {
      key: 'knowledge.edit',
      label: 'Edit the fix library and review suggestions',
      group: 'Knowledge',
      description:
        'Write entries, see drafts and costs, and review suggestions.',
      defaults: defaults(true, true, false),
    },
    {
      key: 'knowledge.publish',
      label: 'Publish guides',
      group: 'Knowledge',
      description:
        'Publish and restore guides, deactivate them, mark them reviewed and clear unsafe flags. Needs Edit the fix library and review suggestions too.',
      defaults: defaults(true, true, false),
    },
    {
      key: 'team.manage',
      label: 'Manage the team',
      group: 'Admin',
      description:
        'See everyone in VRMS with their open work, and unassign or reassign their tickets.',
      defaults: defaults(true, false, false),
      // Admin always keeps it, so no matrix edit hides the team from every admin
      lockedRoles: ['ADMIN'],
      adminOnly: true,
    },
    {
      // VRMS spec 0046, AC-1: without it, a holder of ticket.view_all works only in the garages
      // they were given
      key: 'garages.all',
      label: 'Work in every garage',
      group: 'Admin',
      description:
        'See and handle repairs in every garage, not only the ones you were given.',
      defaults: defaults(true, false, false),
      lockedRoles: ['ADMIN'],
      adminOnly: true,
    },
    {
      // VRMS spec 0046, AC-7 and AC-9
      key: 'team.garages.manage',
      label: "Set people's garages",
      group: 'Admin',
      description:
        'Choose the garages each person handles, and each mechanic’s home garage.',
      defaults: defaults(true, false, false),
      lockedRoles: ['ADMIN'],
      adminOnly: true,
    },
    {
      key: 'settings.manage',
      label: 'Change settings and modules',
      group: 'Admin',
      description:
        'Change thresholds, turn modules on or off, and read the change history.',
      defaults: defaults(true, false, false),
      // Admin always keeps it, so no matrix edit locks everyone out of Settings
      lockedRoles: ['ADMIN'],
      adminOnly: true,
    },
    {
      key: 'lookups.manage',
      label: 'Edit lookup lists',
      group: 'Admin',
      description:
        'Add, rename and deactivate issue categories, vehicle types and corporations.',
      defaults: defaults(true, true, false),
    },
  ],
};
