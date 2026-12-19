import type { AdminUser, TeamListItem, TeamMember } from '@/lib/api'

// Captured from control-api's listUsers, listAllTeams, and listMembers producers
// using synthetic UUID-backed database rows. Keep these responses in sync with
// those producers when their wire contract changes.
export const wizardDirectoryFixture: {
  users: AdminUser[]
  teams: TeamListItem[]
  engineeringMembers: TeamMember[]
  productMembers: TeamMember[]
} = {
  users: [
    {
      id: '00000000-0000-4000-8000-000000000001',
      email: 'alice@example.com',
      name: 'Alice',
      picture: null,
      displayName: null,
      controlAdminId: null,
      activeTeamCount: 1,
      teams: [
        {
          id: '10000000-0000-4000-8000-000000000001',
          name: 'Engineering',
          role: 'member',
        },
      ],
      passwordPendingFromAcceptedInvitation: false,
      lifecycleState: 'active',
    },
    {
      id: '00000000-0000-4000-8000-000000000002',
      email: 'bob@example.com',
      name: 'Bob',
      picture: null,
      displayName: null,
      controlAdminId: null,
      activeTeamCount: 0,
      teams: [],
      passwordPendingFromAcceptedInvitation: false,
      lifecycleState: 'active',
    },
    {
      id: '00000000-0000-4000-8000-000000000101',
      email: 'zz-outside@example.com',
      name: 'Outside Page',
      picture: null,
      displayName: null,
      controlAdminId: null,
      activeTeamCount: 2,
      teams: [
        {
          id: '10000000-0000-4000-8000-000000000001',
          name: 'Engineering',
          role: 'member',
        },
        {
          id: '10000000-0000-4000-8000-000000000002',
          name: 'Product',
          role: 'member',
        },
      ],
      passwordPendingFromAcceptedInvitation: false,
      lifecycleState: 'active',
    },
  ],
  teams: [
    {
      id: '10000000-0000-4000-8000-000000000001',
      name: 'Engineering',
      memberCount: 2,
    },
    {
      id: '10000000-0000-4000-8000-000000000002',
      name: 'Product',
      memberCount: 1,
    },
  ],
  engineeringMembers: [
    {
      id: '00000000-0000-4000-8000-000000000001',
      email: 'alice@example.com',
      name: 'Alice',
      role: 'member',
      status: 'active',
    },
    {
      id: '00000000-0000-4000-8000-000000000101',
      email: 'zz-outside@example.com',
      name: 'Outside Page',
      role: 'member',
      status: 'active',
    },
  ],
  productMembers: [
    {
      id: '00000000-0000-4000-8000-000000000101',
      email: 'zz-outside@example.com',
      name: 'Outside Page',
      role: 'member',
      status: 'active',
    },
  ],
}
