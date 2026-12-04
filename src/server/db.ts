import { DatabaseSync } from "node:sqlite";

/**
 * The SQLite database, through Node's built-in `node:sqlite` — synchronous,
 * no native add-on, one file. One server process owns it; WAL lets a backup
 * read while the app writes.
 *
 * Migrations are an ordered list, applied in a transaction each and counted
 * in `PRAGMA user_version`. Never edit one that has shipped — add the next.
 */

const MIGRATIONS: string[] = [
  // 1: accounts, sign-in, invites.
  `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    is_admin INTEGER NOT NULL DEFAULT 0,
    -- Sealed (see lib/sealed.ts); null until the authenticator is set up.
    totp_secret TEXT,
    -- The last TOTP step accepted, so a code can't be used twice.
    totp_last_counter INTEGER,
    created_at INTEGER NOT NULL,
    password_changed_at INTEGER NOT NULL
  );

  CREATE TABLE recovery_codes (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code_hash TEXT NOT NULL,
    used_at INTEGER
  );
  CREATE INDEX recovery_codes_user ON recovery_codes(user_id);

  CREATE TABLE sessions (
    -- SHA-256 of the cookie value; the value itself is never stored.
    id_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    stage TEXT NOT NULL CHECK (stage IN ('password', 'enroll', 'full')),
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    user_agent TEXT,
    -- The tailnet identity that signed in; the session only works for it.
    tailnet_login TEXT,
    -- A sealed TOTP secret being set up, until its first code confirms it.
    pending_totp_secret TEXT,
    -- Sealed recovery codes, shown until the new account continues past them.
    pending_recovery_codes TEXT
  );
  CREATE INDEX sessions_user ON sessions(user_id);

  CREATE TABLE invites (
    token_hash TEXT PRIMARY KEY,
    created_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    note TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER,
    used_by INTEGER REFERENCES users(id) ON DELETE SET NULL
  );

  CREATE TABLE security_events (
    id INTEGER PRIMARY KEY,
    user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    at INTEGER NOT NULL,
    event TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX security_events_user ON security_events(user_id, at);
  `,
  // 2: facts about the database itself — which kind of server made it.
  `
  CREATE TABLE meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  `,
  // 3: linked institutions, their accounts, daily balances, loan schedules.
  `
  CREATE TABLE connections (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider TEXT NOT NULL CHECK (provider IN ('teller', 'plaid')),
    -- Teller's enrollment id, or Plaid's item id.
    external_id TEXT NOT NULL,
    institution_name TEXT NOT NULL,
    -- Sealed (lib/sealed.ts), bound to provider and external id.
    access_token TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'reconnect', 'error')),
    -- The provider's error code when status isn't ok; never a message with data in it.
    status_code TEXT,
    last_synced_at INTEGER,
    last_attempt_at INTEGER,
    created_at INTEGER NOT NULL,
    UNIQUE (provider, external_id)
  );
  CREATE INDEX connections_user ON connections(user_id);

  CREATE TABLE accounts (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    -- Null for an account MoneyRight works out itself (a loan schedule).
    connection_id INTEGER REFERENCES connections(id) ON DELETE CASCADE,
    external_id TEXT,
    name TEXT NOT NULL,
    institution_name TEXT NOT NULL,
    kind TEXT NOT NULL,
    subtype TEXT,
    mask TEXT,
    currency TEXT NOT NULL DEFAULT 'USD',
    include_in_net_worth INTEGER NOT NULL DEFAULT 1,
    -- The provider stopped returning it (closed, or deselected).
    gone INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    UNIQUE (connection_id, external_id)
  );
  CREATE INDEX accounts_user ON accounts(user_id);

  -- One balance per account per day, the day's last reading winning.
  CREATE TABLE balance_snapshots (
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    day TEXT NOT NULL,
    balance_cents INTEGER NOT NULL,
    available_cents INTEGER,
    recorded_at INTEGER NOT NULL,
    PRIMARY KEY (account_id, day)
  );

  CREATE TABLE loan_schedules (
    account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    principal_cents INTEGER NOT NULL,
    accrued_interest_cents INTEGER NOT NULL DEFAULT 0,
    annual_rate_bps INTEGER NOT NULL,
    monthly_payment_cents INTEGER NOT NULL,
    payment_day INTEGER NOT NULL CHECK (payment_day BETWEEN 1 AND 31),
    anchor_date TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  `,
  // 4: passkeys, as an alternative to the authenticator code.
  `
  CREATE TABLE passkeys (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    -- base64url credential id, from the authenticator.
    credential_id TEXT NOT NULL UNIQUE,
    public_key BLOB NOT NULL,
    counter INTEGER NOT NULL DEFAULT 0,
    transports TEXT,
    -- The host it was made on: a passkey for the tailnet name doesn't work on localhost.
    rp_id TEXT NOT NULL,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  );
  CREATE INDEX passkeys_user ON passkeys(user_id);

  -- The WebAuthn challenge in flight for this session, and when it was issued.
  ALTER TABLE sessions ADD COLUMN webauthn_challenge TEXT;
  ALTER TABLE sessions ADD COLUMN webauthn_challenge_at INTEGER;
  `,
  // 5: homes, vehicles and other things owned, valued from one known point.
  `
  CREATE TABLE asset_valuations (
    account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    value_cents INTEGER NOT NULL,
    as_of TEXT NOT NULL,
    method TEXT NOT NULL CHECK (method IN ('fixed', 'depreciation', 'home_index')),
    -- Depreciation per year in hundredths of a percent; 0 unless method is depreciation.
    annual_rate_bps INTEGER NOT NULL DEFAULT 0,
    -- Five-digit ZIP code, for the home value index.
    zip TEXT,
    updated_at INTEGER NOT NULL
  );

  -- Zillow's home value index, monthly, for the ZIP codes someone has a home in.
  CREATE TABLE home_value_index (
    zip TEXT NOT NULL,
    month TEXT NOT NULL,
    value REAL NOT NULL,
    PRIMARY KEY (zip, month)
  );
  `,
  // 6: equity (loans against assets), transactions, the forecast and goals.
  `
  -- Each loan secures at most one asset; an asset may have several (a mortgage and a HELOC).
  CREATE TABLE asset_loans (
    loan_account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    asset_account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE
  );
  CREATE INDEX asset_loans_asset ON asset_loans(asset_account_id);

  -- The Item's products, from /item/get, comma-separated: transactions are only
  -- fetched for an Item that already has them, since asking adds (and bills) the product.
  ALTER TABLE connections ADD COLUMN products TEXT;
  ALTER TABLE connections ADD COLUMN transactions_cursor TEXT;
  ALTER TABLE connections ADD COLUMN transactions_synced_at INTEGER;

  CREATE TABLE transactions (
    id INTEGER PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    -- Plaid's transaction id.
    external_id TEXT NOT NULL UNIQUE,
    day TEXT NOT NULL,
    -- Plaid's sign: positive is money out of the account, negative money in.
    amount_cents INTEGER NOT NULL,
    name TEXT NOT NULL,
    merchant TEXT,
    -- Plaid's personal finance category, primary and detailed.
    category TEXT,
    category_detailed TEXT,
    pending INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX transactions_account_day ON transactions(account_id, day);

  CREATE TABLE forecast_settings (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    -- Yearly growth assumed for investments, in hundredths of a percent.
    investment_return_bps INTEGER NOT NULL,
    -- Monthly savings added to cash; null means the recent average from transactions.
    monthly_savings_cents INTEGER,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE goals (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    -- Null for a net-worth goal; otherwise one account's balance (or, for a debt, what's owed).
    account_id INTEGER REFERENCES accounts(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    target_cents INTEGER NOT NULL,
    target_date TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX goals_user ON goals(user_id);
  `,
  // 7: a home valued from its address (RentCast's estimate). SQLite can't
  // change a CHECK in place, so the table is rebuilt with the new method.
  `
  CREATE TABLE asset_valuations_new (
    account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    value_cents INTEGER NOT NULL,
    as_of TEXT NOT NULL,
    method TEXT NOT NULL CHECK (method IN ('fixed', 'depreciation', 'home_index', 'address')),
    annual_rate_bps INTEGER NOT NULL DEFAULT 0,
    zip TEXT,
    updated_at INTEGER NOT NULL,
    -- For method address: what was entered, and the last estimate's range and outcome.
    address TEXT,
    estimate_low_cents INTEGER,
    estimate_high_cents INTEGER,
    estimate_attempt_at INTEGER,
    estimate_error TEXT
  );
  INSERT INTO asset_valuations_new (account_id, value_cents, as_of, method, annual_rate_bps, zip, updated_at)
    SELECT account_id, value_cents, as_of, method, annual_rate_bps, zip, updated_at FROM asset_valuations;
  DROP TABLE asset_valuations;
  ALTER TABLE asset_valuations_new RENAME TO asset_valuations;
  `,
  // 8: balances worked back from transactions, before an account's first real reading.
  `
  -- 1 for a balance estimated from transactions (backfill.ts); a real reading replaces it.
  ALTER TABLE balance_snapshots ADD COLUMN estimated INTEGER NOT NULL DEFAULT 0;
  -- When the Item's investment accounts were worked back: once, as their first readings don't move.
  ALTER TABLE connections ADD COLUMN investments_backfilled_at INTEGER;
  `,
  // 9: approving a sign-in from a phone, by push notification.
  `
  -- A browser that gets sign-in requests: usually MoneyRight on a phone's Home Screen.
  CREATE TABLE push_devices (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    -- The push service URL for this browser; only well-known push services are accepted.
    endpoint TEXT NOT NULL UNIQUE,
    -- Sealed JSON {p256dh, auth}: the keys messages are encrypted to.
    keys TEXT NOT NULL,
    -- The address it subscribed from, where its approval links open.
    origin TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  );
  CREATE INDEX push_devices_user ON push_devices(user_id);

  -- One request in flight per half-signed-in session; gone with the session.
  CREATE TABLE push_approvals (
    id INTEGER PRIMARY KEY,
    session_id_hash TEXT NOT NULL UNIQUE REFERENCES sessions(id_hash) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    -- Shown on the signing-in screen, typed on the phone: approving takes seeing both.
    number TEXT NOT NULL,
    -- Which browser, from where — shown on the phone.
    detail TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied')),
    wrong_tries INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    decided_at INTEGER,
    decided_by INTEGER REFERENCES push_devices(id) ON DELETE SET NULL
  );

  -- The link each device was sent; SHA-256 of it, like every other bearer value.
  CREATE TABLE push_approval_links (
    token_hash TEXT PRIMARY KEY,
    approval_id INTEGER NOT NULL REFERENCES push_approvals(id) ON DELETE CASCADE,
    device_id INTEGER NOT NULL REFERENCES push_devices(id) ON DELETE CASCADE
  );
  CREATE INDEX push_approval_links_approval ON push_approval_links(approval_id);
  `,
  // 10: signing in with a passkey alone, before there's any session to hold the challenge.
  `
  CREATE TABLE passkey_challenges (
    -- SHA-256 of the random id the browser holds while the passkey prompt is up.
    id_hash TEXT PRIMARY KEY,
    challenge TEXT NOT NULL,
    rp_id TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  `,
  // 11: a budget — lines planned by hand, checked against transactions (lib/budget.ts).
  `
  CREATE TABLE budget_lines (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('income', 'expense')),
    -- fixed: the same each time; variable: predicted from history; card: everything on a card no other line claims.
    mode TEXT NOT NULL CHECK (mode IN ('fixed', 'variable', 'card')),
    -- Per charge: a quarterly bill's quarterly amount; for variable lines and cards, the estimate.
    amount_cents INTEGER NOT NULL,
    frequency TEXT NOT NULL CHECK (frequency IN ('monthly', 'quarterly', 'yearly')),
    due_day INTEGER CHECK (due_day BETWEEN 1 AND 31),
    autopay INTEGER NOT NULL DEFAULT 0,
    -- Comma-separated words matched against a transaction's name and merchant.
    match_terms TEXT NOT NULL DEFAULT '',
    -- A card line's card; on another line, the only account its charges count from.
    account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
    statement_close_day INTEGER CHECK (statement_close_day BETWEEN 1 AND 31),
    seasonal TEXT NOT NULL DEFAULT 'none',
    created_at INTEGER NOT NULL
  );
  CREATE INDEX budget_lines_user ON budget_lines(user_id);

  -- Transactions placed by hand: toward a line, or (line_id null) left out of the budget.
  CREATE TABLE budget_choices (
    transaction_id INTEGER PRIMARY KEY REFERENCES transactions(id) ON DELETE CASCADE,
    line_id INTEGER REFERENCES budget_lines(id) ON DELETE CASCADE
  );
  CREATE INDEX budget_choices_line ON budget_choices(line_id);

  CREATE TABLE budget_settings (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    -- Two-letter state, for the climate that shapes seasonal bills.
    home_state TEXT
  );

  -- Where the forecast's monthly savings come from: 'budget', 'measured' or 'fixed'.
  -- Null (as before budgets): fixed if an amount is set, else the budget if there is one, else measured.
  ALTER TABLE forecast_settings ADD COLUMN savings_source TEXT;
  `,
];

export function openDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  migrate(db);
  return db;
}

export function migrate(db: DatabaseSync) {
  const { user_version: current } = db.prepare("PRAGMA user_version").get() as { user_version: number };
  if (current > MIGRATIONS.length) {
    throw new Error(`Database is at version ${current}, newer than this build knows (${MIGRATIONS.length}).`);
  }
  for (let v = current; v < MIGRATIONS.length; v++) {
    transaction(db, () => {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
    });
  }
}

/** Runs `fn` in one transaction, rolled back if it throws. */
export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
