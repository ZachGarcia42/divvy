create table if not exists users (
  id text primary key,
  email text not null unique,
  display_name text not null,
  home_currency text not null default 'USD',
  suspended_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists sessions (
  token_hash text primary key,
  user_id text not null references users(id),
  expires_at timestamptz not null
);

create table if not exists magic_links (
  token_hash text primary key,
  email text not null,
  purpose text not null,
  user_id text,
  expires_at timestamptz not null,
  used_at timestamptz
);

create table if not exists participants (
  id text primary key,
  display_name text not null,
  email text,
  user_id text unique references users(id),
  created_at timestamptz not null default now()
);

create table if not exists groups (
  id text primary key,
  name text not null,
  settlement_currency text not null,
  timezone text not null,
  simplify boolean not null default true,
  archived_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists memberships (
  group_id text not null references groups(id) on delete cascade,
  participant_id text not null references participants(id),
  default_weight integer,
  muted boolean not null default false,
  removed_at timestamptz,
  primary key (group_id, participant_id)
);

create table if not exists categories (
  id text primary key,
  group_id text references groups(id) on delete cascade,
  label text not null,
  fixed boolean not null default false
);

create table if not exists expenses (
  id text primary key,
  group_id text not null references groups(id),
  expense_date text not null,
  description text not null,
  category_id text not null,
  kind text not null,
  original_currency text not null,
  original_minor integer not null,
  settlement_minor integer not null,
  rate text,
  overridden boolean not null default false,
  version integer not null default 1,
  recurrence_id text,
  deleted_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists expense_lines (
  expense_id text not null references expenses(id) on delete cascade,
  participant_id text not null,
  role text not null,
  minor integer not null,
  primary key (expense_id, participant_id, role)
);

create table if not exists expense_items (
  id text primary key,
  expense_id text not null references expenses(id) on delete cascade,
  label text not null,
  minor integer not null,
  position integer not null
);

create table if not exists expense_item_people (
  item_id text not null references expense_items(id) on delete cascade,
  participant_id text not null,
  primary key (item_id, participant_id)
);

create table if not exists expense_extras (
  expense_id text primary key references expenses(id) on delete cascade,
  tax_minor integer not null default 0,
  tip_minor integer not null default 0,
  discount_minor integer not null default 0
);

create table if not exists settlements (
  id text primary key,
  group_id text not null references groups(id),
  settlement_date text not null,
  from_participant_id text not null,
  to_participant_id text not null,
  minor integer not null,
  note text not null default '',
  version integer not null default 1,
  deleted_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists activity (
  id text primary key,
  group_id text not null,
  actor_participant_id text,
  kind text not null,
  summary text not null,
  payload text not null,
  created_at timestamptz not null default now()
);

create table if not exists comments (
  id text primary key,
  group_id text not null,
  target_type text not null,
  target_id text not null,
  author_participant_id text not null,
  body text not null,
  created_at timestamptz not null default now(),
  deleted_at timestamptz
);

create table if not exists notifications (
  id text primary key,
  user_id text not null,
  kind text not null,
  title text not null,
  body text not null,
  group_id text,
  read_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists invites (
  id text primary key,
  group_id text not null,
  email text,
  token text,
  token_hash text not null unique,
  expires_at timestamptz not null,
  accepted_at timestamptz,
  created_by_user_id text not null,
  created_at timestamptz not null default now(),
  kind text not null default 'email'
);

create table if not exists blocks (
  blocker_user_id text not null,
  blocked_user_id text not null,
  primary key (blocker_user_id, blocked_user_id)
);

create table if not exists nudges (
  id text primary key,
  group_id text not null,
  from_user_id text not null,
  to_participant_id text not null,
  nudge_date text not null,
  unique (group_id, from_user_id, to_participant_id, nudge_date)
);

create table if not exists recurrences (
  id text primary key,
  group_id text not null,
  description text not null,
  category_id text not null,
  kind text not null,
  settlement_minor integer not null,
  payers text not null,
  shares text not null,
  frequency text not null,
  start_date text not null,
  next_date text not null,
  end_date text,
  paused boolean not null default false,
  pause_reason text
);

create table if not exists reports (
  id text primary key,
  reporter_user_id text not null,
  target_type text not null,
  target_id text not null,
  reason text not null,
  created_at timestamptz not null default now()
);

create table if not exists outbound_emails (
  id text primary key,
  to_email text not null,
  subject text not null,
  body text not null,
  created_at timestamptz not null default now()
);

create table if not exists images (
  id text primary key,
  expense_id text not null,
  content_type text not null,
  data_base64 text not null,
  created_at timestamptz not null default now()
);

create table if not exists fx_rates (
  base text not null,
  quote text not null,
  rate_date text not null,
  rate text not null,
  primary key (base, quote, rate_date)
);

alter table invites alter column email drop not null;
alter table invites add column if not exists token text;
alter table invites add column if not exists kind text not null default 'email';
create unique index if not exists invites_share_token on invites (token);
alter table magic_links add column if not exists next_path text;
alter table magic_links add column if not exists code_hash text;
alter table magic_links add column if not exists code_expires_at timestamptz;
alter table magic_links add column if not exists code_attempts integer not null default 0;
alter table magic_links add column if not exists code_superseded_at timestamptz;
alter table magic_links add column if not exists code_locked_at timestamptz;
create index if not exists magic_links_email on magic_links (email);

-- Design v2: how an expense was split, and what was typed, so editing reopens it as the person left it.
-- Share amounts themselves stay integer minor units in expense_lines. migrate.ts backfills split_method for old rows.
alter table expenses add column if not exists split_method text;
alter table expenses add column if not exists split_inputs text;

-- Who changed what and when. changes is a JSON list of {field, from, to}; null means a legacy row with no detail.
create table if not exists expense_history (
  id text primary key,
  seq bigint generated always as identity,
  expense_id text not null references expenses(id) on delete cascade,
  actor_participant_id text,
  kind text not null,
  changes text,
  created_at timestamptz not null default now()
);
create index if not exists expense_history_expense on expense_history(expense_id, created_at);

create index if not exists memberships_participant on memberships(participant_id);
create index if not exists expenses_group on expenses(group_id);
create index if not exists activity_group on activity(group_id, created_at);
-- Activity feed paging: newest first within a group, ties broken by id (additive; no data changes).
create index if not exists activity_feed on activity(group_id, created_at desc, id desc);

create table if not exists user_identities (
  provider text not null,
  sub text not null,
  user_id text not null references users(id),
  email text,
  created_at timestamptz not null default now(),
  primary key (provider, sub)
);
create index if not exists user_identities_user on user_identities (user_id);

create table if not exists used_id_tokens (
  provider text not null,
  token_key text not null,
  expires_at timestamptz not null,
  primary key (provider, token_key)
);

-- Design v2: an optional single emoji icon per group (set from a template or the picker).
alter table groups add column if not exists emoji text;

-- Multiple currencies: where each expense's rate came from, and which day it was published for.
-- (original_currency, original_minor, settlement_minor, rate already exist; same-currency expenses are rate 1 and keep rate null.)
alter table expenses add column if not exists rate_source text;
alter table expenses add column if not exists rate_date text;
alter table fx_rates add column if not exists source_date text;
alter table fx_rates add column if not exists fetched_at timestamptz not null default now();

-- Receipt photos: at most one per expense. The bytes live on disk (data/photos/<id>), never in the database; this row says
-- which file belongs to which expense. Additive: no existing table or column changes.
create table if not exists expense_photos (
  id text primary key,
  expense_id text not null unique references expenses(id) on delete cascade,
  content_type text not null,
  bytes integer not null,
  uploaded_by text,
  created_at timestamptz not null default now()
);

-- End-to-end encryption key storage. Additive: unused while E2E_ENCRYPTION is off.
-- The server stores wrapped blobs and public keys only. Private keys and PRF output never arrive.
create table if not exists e2e_identity_keys (
  user_id text primary key references users(id),
  box_public text not null,
  sign_public text not null,
  signature text not null,
  created_at timestamptz not null default now()
);

create table if not exists e2e_passkeys (
  credential_id text primary key,
  user_id text not null references users(id),
  public_key text not null,
  sign_count integer not null default 0,
  transports text not null default '[]',
  aaguid text,
  created_at timestamptz not null default now(),
  last_used_at timestamptz
);
create index if not exists e2e_passkeys_user on e2e_passkeys (user_id);

create table if not exists e2e_key_wraps (
  id text primary key,
  user_id text not null references users(id),
  kind text not null,
  credential_id text,
  wrapped_blob text not null,
  salt text,
  created_at timestamptz not null default now()
);
create index if not exists e2e_key_wraps_user on e2e_key_wraps (user_id);

alter table groups add column if not exists encryption_state text not null default 'plaintext';
alter table groups add column if not exists encryption_epoch integer not null default 0;
alter table groups add column if not exists name_ciphertext text;
alter table groups add column if not exists emoji_ciphertext text;
alter table groups add column if not exists rotation_pending boolean not null default false;
alter table participants alter column display_name drop not null;

create table if not exists e2e_group_envelopes (
  group_id text not null references groups(id) on delete cascade,
  epoch integer not null,
  user_id text not null references users(id),
  sealed_key text not null,
  created_at timestamptz not null default now(),
  primary key (group_id, epoch, user_id)
);

create table if not exists e2e_records (
  group_id text not null references groups(id) on delete cascade,
  record_id text not null,
  record_type text not null,
  epoch integer not null,
  version integer not null default 1,
  ciphertext text not null,
  updated_at timestamptz not null default now(),
  primary key (group_id, record_id, record_type)
);

create table if not exists e2e_balance_snapshots (
  group_id text primary key references groups(id) on delete cascade,
  epoch integer not null,
  stamp text not null,
  ciphertext text not null,
  signature text not null,
  signer_user_id text not null references users(id),
  updated_at timestamptz not null default now()
);

create table if not exists e2e_migration_locks (
  group_id text primary key references groups(id) on delete cascade,
  user_id text not null references users(id),
  started_at timestamptz not null default now()
);

alter table groups add column if not exists plaintext_retained boolean not null default false;

create table if not exists e2e_pending_wraps (
  group_id text not null references groups(id) on delete cascade,
  user_id text not null references users(id),
  created_at timestamptz not null default now(),
  primary key (group_id, user_id)
);

create table if not exists e2e_device_links (
  id text primary key,
  user_id text not null references users(id),
  code text not null,
  ephemeral_public text not null,
  sealed_blob text,
  expires_at timestamptz not null
);

-- Account deletion: tombstone timestamps. Additive; existing rows stay null (live accounts).
alter table users add column if not exists deleted_at timestamptz;
alter table participants add column if not exists deleted_at timestamptz;
-- Who caused a notification, and the ids needed to rewrite only that person's slot later.
alter table notifications add column if not exists actor_participant_id text;
alter table notifications add column if not exists payload text;

-- Payment links: each person's own Venmo / PayPal.me / Cash App / Zelle names (nullable, validated by the API).
alter table users add column if not exists venmo_handle text;
alter table users add column if not exists paypal_handle text;
alter table users add column if not exists cashapp_handle text;
alter table users add column if not exists zelle_handle text;
