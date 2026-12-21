import type { RouteEnv } from '@server/kernel/http'
import type { Events, SiteSettings } from '@server/modules/platform'
import type {
  Accounts,
  AppPasswordsRepo,
  AuthenticatedUser,
  Mailer,
  MembersRepo,
  UserInvitationsRepo,
  UserSettings,
} from '../ports'

export interface IdentityRouteDeps {
  accounts: Accounts
  appPasswordsRepo: AppPasswordsRepo
  membersRepo: MembersRepo
  invitationsRepo: UserInvitationsRepo
  userSettings: UserSettings
  siteSettings: SiteSettings
  mailer: Mailer | undefined
  events: Events
}

export type IdentityEnv = RouteEnv<IdentityRouteDeps, { user: AuthenticatedUser; sessionId: string }>
