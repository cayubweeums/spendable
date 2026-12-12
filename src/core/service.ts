import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { accountTitle, inferKind, isAccountKind, kindFromRole, mergeBankAccount, roleForKind } from "./bank";
import { diffDays, isISODate, isoToLocalNoonUnix, localISODate, parsePaydayDays, postedToISO, type DateFormat, type PaydayFrequency } from "./dates";
import * as store from "./db";
import { SpendableError, scrubSecrets } from "./errors";
import { parseImport } from "./import";
import { parseYnab, type YnabCharge } from "./ynab";
import { decimalToCents, formatMoney } from "./money";
import {
  defaultNotifyConfig,
  deliverNotify,
  notifyIsDue,
  parseNotifyConfig,
  renderNotifyTemplate,
  validateNotifyPatch,
  type NotifyConfig,
} from "./notify";
import { hashPassword, passwordMatches } from "./password";
import { unzipDatabase, zipDatabase } from "./zip";
import {
  clearedFlag,
  isRuleField,
  normalizeContains,
  RULE_FIELD_OPS,
  ruleMatches,
  ruleSource,
  type CategoryRule,
  type MatchRule,
  type RuleOp,
} from "./rules";
import { sanitizeLabel } from "./sanitize";
import { claimAccessUrl, fetchAccountSet } from "./simplefin";
import { computeSpendable, monthReport } from "./spendable";
import { SYNC_HOUR_CHOICES, syncIsDue, type SyncSchedule } from "./sync-due";
import type { AccountKind, Category, Payee, PayMode, PlanKind, Role, Settings, Snapshot, Transaction } from "./types";

export const SYNC_INTERVAL_MS = 12 * 60 * 60 * 1000;
export { syncIsDue, type SyncSchedule };
export const SESSION_COOKIE = "spendable_session";
export const SESSION_MAX_AGE_SEC = 30 * 24 * 60 * 60;

// shortcut: session cookie is not marked Secure, set Secure when the app is served over https
export const sessionCookie = {
  httpOnly: true,
  sameSite: "lax" as const,
  path: "/",
  maxAge: SESSION_MAX_AGE_SEC,
};

const ROLES: Role[] = ["spend", "reserve", "credit", "ignore"];
const PAY_MODES: PayMode[] = ["full", "minimum", "none"];
const FREQUENCIES: PaydayFrequency[] = ["weekly", "biweekly", "monthly", "days"];

export function closeDb(): void {
  store.closeDb();
}

function assertPassword(password: string): void {
  if (password.length < 8 || password.length > 128) {
    throw new SpendableError("Use 8 to 128 characters.", "weak_password");
  }
}

function startSession(): string {
  return store.insertSession(randomBytes(32).toString("base64url"), Date.now() + SESSION_MAX_AGE_SEC * 1000);
}

export function passwordIsSet(): boolean {
  if (store.isSealed()) return true;
  return store.getMeta("password_hash") !== "";
}

export function establishPassword(password: string, confirm: string, name = ""): string {
  assertPassword(password);
  if (password !== confirm) throw new SpendableError("Those passwords do not match.", "password_mismatch");
  if (store.isSealed()) throw new SpendableError("A password is already set.", "password_set");
  const cleaned = sanitizeLabel(name, 40);
  store.withTransaction(() => {
    if (store.getMeta("password_hash")) throw new SpendableError("A password is already set.", "password_set");
    store.setMeta("password_hash", hashPassword(password));
    if (cleaned) store.setMeta("user_name", cleaned);
  });
  store.seal(password);
  return startSession();
}

function ownerName(): string {
  return store.isAdminFile() && store.isUnlocked() ? sanitizeLabel(store.getMeta("user_name"), 40) : "";
}

// shortcut: wrong passwords are not rate limited, add a delay if this port is reachable beyond the host
// shortcut: the admin name is inside the sealed file, so a wrong name still tries that password. A name stored beside the file waits.
export function signIn(password: string, name = ""): string {
  const cleaned = sanitizeLabel(name, 40);
  const namedFile = cleaned ? store.userFile(cleaned) : "";
  if (namedFile && store.fileExists(namedFile)) store.useFile(namedFile);
  else if (!store.isAdminFile()) store.useFile(store.adminFile());
  let opened = false;
  if (store.isSealed()) {
    if (!store.isUnlocked()) {
      store.unlock(password);
      opened = true;
    } else if (!passwordMatches(password, store.getMeta("password_hash"))) {
      throw new SpendableError("That password is wrong.", "bad_password", 401);
    }
  } else {
    const stored = store.getMeta("password_hash");
    if (!stored) throw new SpendableError("Choose a password first.", "no_password");
    if (!passwordMatches(password, stored)) throw new SpendableError("That password is wrong.", "bad_password", 401);
    store.seal(password);
  }
  const owner = ownerName();
  const nameOk = namedFile && store.fileExists(namedFile) ? true : owner ? owner.toLowerCase() === cleaned.toLowerCase() : cleaned === "";
  if (!nameOk) {
    if (opened) store.lock();
    throw new SpendableError("That password is wrong.", "bad_password", 401);
  }
  return startSession();
}

export function isAdmin(): boolean {
  return store.isUnlocked() && store.isAdminFile();
}

export function mustChangePassword(): boolean {
  return store.isUnlocked() && store.getMeta("must_change") === "1";
}

export function signupOpen(): boolean {
  return process.env.SPENDABLE_SIGNUP === "1";
}

function createNamedUser(name: string, password: string): void {
  assertPassword(password);
  const cleaned = sanitizeLabel(name, 40);
  if (!cleaned) throw new SpendableError("A user needs a name.", "bad_user");
  const owner = ownerName();
  if (owner && owner.toLowerCase() === cleaned.toLowerCase()) throw new SpendableError("That name is taken.", "bad_user");
  store.sealFresh(store.userFile(cleaned), password, {
    initialized: "1",
    must_change: "1",
    password_hash: hashPassword(password),
  });
}

export function addUser(name: string, password: string): void {
  if (!isAdmin()) throw new SpendableError("Only the admin can add a user.", "forbidden", 403);
  createNamedUser(name, password);
}

export function registerUser(name: string, password: string): string {
  if (!signupOpen()) throw new SpendableError("Sign-up is off.", "forbidden", 403);
  createNamedUser(name, password);
  return signIn(password, name);
}

export function changePassword(password: string, confirm: string): void {
  if (!store.isUnlocked()) throw new SpendableError("Sign in first.", "locked", 401);
  if (!mustChangePassword()) throw new SpendableError("The password is already set.", "password_set");
  assertPassword(password);
  if (password !== confirm) throw new SpendableError("Those passwords do not match.", "password_mismatch");
  if (passwordMatches(password, store.getMeta("password_hash"))) {
    throw new SpendableError("Choose a new password.", "password_same");
  }
  store.setMeta("password_hash", hashPassword(password));
  store.setMeta("must_change", "0");
  store.reseal(password);
}

export function sessionIsOpen(token: string | null | undefined, now = Date.now()): boolean {
  if (!token) return false;
  if (store.isSealed() && !store.isUnlocked()) return false;
  return store.sessionOpen(token, now);
}

// shortcut: a name is unique. An expiry waits. A locked file stays locked.
function accessHash(token: string): string {
  return createHash("sha256").update(token).digest("base64url");
}

export function listAccessTokens(): { name: string; lastUsed: number | null }[] {
  if (!store.isUnlocked()) return [];
  return store.listAccessTokens();
}

export function issueAccessToken(name: string): { name: string; token: string } {
  if (!store.isUnlocked()) throw new SpendableError("Sign in first.", "locked", 401);
  const cleaned = sanitizeLabel(name, 40);
  if (!cleaned) throw new SpendableError("A token needs a name.", "bad_token");
  if (store.listAccessTokens().some((row) => row.name.toLowerCase() === cleaned.toLowerCase())) {
    throw new SpendableError("That name is taken.", "bad_token");
  }
  const token = randomBytes(32).toString("base64url");
  store.insertAccessToken(cleaned, accessHash(token));
  return { name: cleaned, token };
}

export function revokeAccessToken(name: string): void {
  if (!store.isUnlocked()) throw new SpendableError("Sign in first.", "locked", 401);
  store.deleteAccessToken(sanitizeLabel(name, 40));
}

export function accessTokenMatches(header: string | null): boolean {
  if (!header || !store.isUnlocked()) return false;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  if (!match) return false;
  const got = Buffer.from(accessHash(match[1]));
  for (const row of store.accessTokenRows()) {
    const have = Buffer.from(row.hash);
    if (got.length === have.length && timingSafeEqual(got, have)) {
      store.touchAccessToken(row.name, Math.floor(Date.now() / 1000));
      return true;
    }
  }
  return false;
}

export function closeSession(token: string | null | undefined): void {
  if (!store.isUnlocked()) {
    if (!store.isSealed() && token) store.deleteSession(token);
    return;
  }
  if (token) store.deleteSession(token);
  store.lock();
}

export function downloadBackup(): Buffer {
  return zipDatabase(store.readDatabaseFile());
}

export function restoreBackup(bytes: Buffer): void {
  store.replaceDatabase(unzipDatabase(bytes));
}

export function ready(): void {
  if (store.getMeta("initialized") === "1") return;
  store.withTransaction(() => {
    if (store.getMeta("initialized") === "1") return;
    store.seedDemo();
    store.setMeta("initialized", "1");
  });
}

export function getReport() {
  const snapshot = getSnapshot();
  const spendIds = new Set(
    snapshot.deposits
      .filter((account) => account.role === "spend" && account.currency === snapshot.currency)
      .map((account) => account.id),
  );
  const names = store.payeeNamesByDescription();
  const report = monthReport(store.listTransactions(), spendIds, snapshot.today, snapshot.depositsCents - snapshot.owedCents);
  for (const day of report.days) {
    for (const charge of day.charges) charge.payee = names.get(charge.payee) || charge.payee;
  }
  return { ...report, currency: snapshot.currency, today: snapshot.today };
}

export function getSnapshot(): Snapshot {
  ready();
  const connection = store.getConnection();
  const settings = store.readSettings();
  return computeSpendable({
    ...settings,
    today: localISODate(),
    demo: store.getMeta("demo") === "1",
    syncedAt: connection?.lastSyncAt ?? null,
    syncErrors: connection?.errors ?? [],
    accounts: store.listAccounts(),
    bills: store.listBills(),
    projections: store.listProjections(),
    transactions: store.listTransactions(),
    hideAmounts: store.getMeta("hide_amounts") === "1",
    dateFormat: getDisplay().date,
  });
}

export function listAccounts() {
  ready();
  return store.listAccounts();
}

export function listBills() {
  ready();
  return store.listBills();
}

export const PLAN_KINDS = [
  ["income", "Income"],
  ["saving", "Saving"],
  ["expense", "Expense"],
] as const;

export function listProjections() {
  ready();
  return store.listProjections();
}

export const FILTER_FIELDS = [
  ["payee", "Payee"],
  ["account", "Account"],
  ["category", "Category"],
  ["date", "Date"],
  ["notes", "Notes"],
  ["amount", "Amount"],
  ["tag", "Tag"],
] as const;

export type ChargeFilter = { field: (typeof FILTER_FIELDS)[number][0]; op: RuleOp; value: string };

export function normalizeFilter(input: { field: string; op: string; value: string }): ChargeFilter {
  const field = FILTER_FIELDS.find(([id]) => id === input.field)?.[0];
  if (!field) throw new SpendableError("Not a choice.", "bad_filter");
  const ops: readonly string[] = RULE_FIELD_OPS[field];
  if (!ops.includes(input.op)) throw new SpendableError("That comparison does not fit.", "bad_filter");
  const value = sanitizeLabel(input.value, 180);
  if (!value) throw new SpendableError("Add a value.", "bad_filter");
  if (field === "date" && !isISODate(value)) throw new SpendableError("Date should be YYYY-MM-DD.", "bad_date");
  if (field === "amount") dollarsToCents(value, "Amount");
  return { field, op: input.op as RuleOp, value };
}

export function encodeFilter(filter: ChargeFilter): string {
  return `${filter.field}\t${filter.op}\t${filter.value}`;
}

export function decodeFilter(raw: string): ChargeFilter | null {
  const [field, op, ...rest] = raw.split("\t");
  if (!field || !op) return null;
  try {
    return normalizeFilter({ field, op, value: rest.join("\t") });
  } catch {
    return null;
  }
}

function chargeMatches(filter: ChargeFilter, txn: Transaction, account: string, payee: string): boolean {
  const fact = {
    importedPayee: txn.description,
    payee,
    description: txn.description,
    account,
    category: txn.category ?? "",
    date: postedToISO(txn.posted) ?? "",
    notes: txn.note ?? "",
    amountCents: txn.amountCents,
    tags: txn.tags ?? [],
    cleared: txn.cleared === true,
  };
  if (filter.field === "payee") {
    return ruleMatches({ ...filter, field: "payee" }, fact) || ruleMatches({ ...filter, field: "imported_payee" }, fact);
  }
  if (filter.field === "category") {
    const names = [txn.category ?? "", ...(txn.splits ?? []).map((part) => part.category)];
    return names.some((category) => category !== "" && ruleMatches(filter, { ...fact, category }));
  }
  return ruleMatches(filter, fact);
}

export function needsCategory(txn: { category: string | null; splits?: { category: string }[] }): boolean {
  if (txn.category) return false;
  return !(txn.splits ?? []).some((part) => part.category);
}

export function chargesReturn(value: string): string {
  if (value === "/charges" || /^\/charges\?[A-Za-z0-9=&%._-]*$/.test(value)) return value;
  return "/";
}

function csvCell(value: string): string {
  return /[",\n\r]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

// shortcut: one row per charge. A split stays in the category cell. The file uses an ISO date and a dot, not the screen format.
export function transactionsCsv(): string {
  ready();
  const accounts = new Map(store.listAccounts().map((account) => [account.id, accountTitle(account)]));
  const payees = store.payeeNamesByDescription();
  const lines = ["date,account,payee,amount,category,note,tags"];
  const rows = [...store.listTransactions()].sort((a, b) => b.posted - a.posted || a.description.localeCompare(b.description));
  for (const txn of rows) {
    const category = txn.splits?.length
      ? txn.splits.map((part) => `${part.category} ${(part.amountCents / 100).toFixed(2)}`).join("; ")
      : (txn.category ?? "");
    lines.push(
      [
        postedToISO(txn.posted) ?? "",
        accounts.get(txn.accountId) ?? "",
        payees.get(txn.description) ?? txn.description,
        (txn.amountCents / 100).toFixed(2),
        category,
        txn.note ?? "",
        (txn.tags ?? []).join(", "),
      ]
        .map(csvCell)
        .join(","),
    );
  }
  return `${lines.join("\n")}\n`;
}

export function importCharges(input: {
  accountId: string;
  text: string;
  name: string;
  date: string;
  sign: string;
  dateColumn: string;
  amountColumn: string;
  payeeColumn: string;
}): { imported: number } {
  ready();
  if (!store.getAccount(input.accountId)) throw new SpendableError("No account with that id.", "not_found", 404);
  const ext = input.name.toLowerCase().split(".").pop();
  if (ext !== "csv" && ext !== "qif" && ext !== "ofx" && ext !== "qfx") {
    throw new SpendableError("Use a csv, qif, ofx, or qfx file.", "bad_import");
  }
  if (input.date !== "mdy" && input.date !== "dmy" && input.date !== "ymd") {
    throw new SpendableError("Not a choice.", "bad_display");
  }
  if (input.sign !== "as" && input.sign !== "flip") throw new SpendableError("Not a choice.", "bad_display");
  const rows = parseImport(input.text, {
    kind: ext,
    date: input.date as DateFormat,
    sign: input.sign,
    dateColumn: input.dateColumn,
    amountColumn: input.amountColumn,
    payeeColumn: input.payeeColumn,
  });
  let imported = 0;
  store.withTransaction(() => {
    imported = addImported(input.accountId, rows);
    if (imported > 0) {
      store.applyImportedRules();
      store.applyCategoryRules();
    }
  });
  return { imported };
}

export function importYnab(bytes: Buffer, name: string): { imported: number } {
  ready();
  const rows = parseYnab(bytes, name);
  const accounts = new Map(store.listAccounts().map((account) => [accountTitle(account).trim().toLowerCase(), account.id]));
  const grouped = new Map<string, YnabCharge[]>();
  for (const row of rows) {
    const accountId = accounts.get(row.account.trim().toLowerCase());
    if (!accountId) continue;
    const list = grouped.get(accountId) ?? [];
    list.push(row);
    grouped.set(accountId, list);
  }
  if (grouped.size === 0) throw new SpendableError("No account with that name.", "not_found", 404);
  let imported = 0;
  store.withTransaction(() => {
    for (const [accountId, list] of grouped) imported += addImported(accountId, list);
    if (imported > 0) {
      store.applyImportedRules();
      store.applyCategoryRules();
    }
  });
  return { imported };
}

function addImported(accountId: string, rows: { posted: string; amountCents: number; description: string; category?: string | null; note?: string; cleared?: boolean; splits?: { category: string; amountCents: number }[] }[]): number {
  const seen = new Set(
    store
      .listTransactions()
      .filter((txn) => txn.accountId === accountId)
      .map((txn) => chargeKey(txn.amountCents, txn.description, postedToISO(txn.posted))),
  );
  let imported = 0;
  for (const row of rows) {
    const key = chargeKey(row.amountCents, row.description, row.posted);
    if (seen.has(key)) continue;
    seen.add(key);
    const id = `import_${randomUUID()}`;
    const splits = (row.splits ?? []).filter((part) => part.category && part.amountCents !== 0);
    const split = splits.length >= 2 && splits.reduce((total, part) => total + part.amountCents, 0) === row.amountCents;
    store.insertTransaction({
      id,
      accountId,
      posted: isoToLocalNoonUnix(row.posted),
      amountCents: row.amountCents,
      description: row.description,
      pending: false,
      category: split ? null : row.category || null,
    });
    if (!split && row.category) store.setTransactionCategory(id, row.category);
    if (split) {
      for (const part of splits) store.insertCategory(part.category);
      store.replaceSplits(id, splits);
      store.setTransactionCategory(id, null);
    }
    if (row.note) store.setTransactionNote(id, row.note);
    if (row.cleared) store.setTransactionCleared(id, true);
    imported += 1;
  }
  return imported;
}

function chargeKey(amountCents: number, description: string, iso: string | null): string {
  return `${amountCents}\t${description}\t${iso ?? ""}`;
}

// shortcut: same amount and payee within 2 days. A second coffee that week can be the one that matches. A bank row already stored stays beside it.
function takeBankDate(
  hands: { id: string; posted: number; amountCents: number; description: string }[],
  used: Set<string>,
  txn: { id: string; posted: number; amountCents: number; description: string; pending: boolean },
): boolean {
  if (txn.pending || store.getTransaction(txn.id)) return false;
  const bankIso = postedToISO(txn.posted);
  if (!bankIso) return false;
  const match = hands.find((row) => {
    if (used.has(row.id) || row.amountCents !== txn.amountCents || row.description !== txn.description) return false;
    const iso = postedToISO(row.posted);
    return iso != null && Math.abs(diffDays(iso, bankIso)) <= 2;
  });
  if (!match) return false;
  used.add(match.id);
  store.setTransactionPosted(match.id, txn.posted);
  return true;
}

export function listTransactions(since?: string, conditions: ChargeFilter[] = []) {
  ready();
  let rows = store.listTransactions();
  if (since) {
    if (!isISODate(since)) throw new SpendableError("since should be YYYY-MM-DD.", "bad_date");
    rows = rows.filter((txn) => {
      const iso = postedToISO(txn.posted);
      return iso != null && iso >= since;
    });
  }
  if (conditions.length === 0) return rows;
  const accounts = new Map(store.listAccounts().map((account) => [account.id, accountTitle(account)]));
  const payees = store.payeeNamesByDescription();
  return rows.filter((txn) =>
    conditions.every((filter) => chargeMatches(filter, txn, accounts.get(txn.accountId) ?? "", payees.get(txn.description) ?? txn.description)),
  );
}

export function listSavedFilters(): { name: string; conditions: ChargeFilter[] }[] {
  ready();
  const groups = new Map<string, ChargeFilter[]>();
  for (const row of store.listFilterRows()) {
    const filter = decodeFilter(`${row.field}\t${row.op}\t${row.value}`);
    if (!filter) continue;
    const list = groups.get(row.name) ?? [];
    list.push(filter);
    groups.set(row.name, list);
  }
  return [...groups].map(([name, conditions]) => ({ name, conditions }));
}

export function readSavedFilter(name: string): ChargeFilter[] {
  return listSavedFilters().find((filter) => filter.name === name)?.conditions ?? [];
}

export function saveNamedFilter(name: string, conditions: { field: string; op: string; value: string }[]): string {
  ready();
  const cleaned = sanitizeLabel(name, 40);
  if (!cleaned) throw new SpendableError("A filter needs a name.", "bad_filter");
  if (conditions.length === 0) throw new SpendableError("Add a condition.", "bad_filter");
  if (conditions.length > 8) throw new SpendableError("Eight conditions.", "bad_filter");
  const rows = conditions.map((condition) => normalizeFilter(condition));
  store.withTransaction(() => store.replaceFilter(cleaned, rows));
  return cleaned;
}

export function removeNamedFilter(name: string): void {
  ready();
  const cleaned = sanitizeLabel(name, 40);
  if (!cleaned || store.deleteFilter(cleaned) === 0) throw new SpendableError("No filter with that name.", "not_found", 404);
}

export type Display = {
  date: "mdy" | "dmy" | "ymd";
  number: "us" | "eu";
  weekStart: 0 | 1;
  hideCents: boolean;
};

export function getDisplay(): Display {
  ready();
  const date = store.getMeta("date_format", "mdy");
  const number = store.getMeta("number_format", "us");
  return {
    date: date === "dmy" || date === "ymd" ? date : "mdy",
    number: number === "eu" ? "eu" : "us",
    weekStart: store.getMeta("week_start", "0") === "1" ? 1 : 0,
    hideCents: store.getMeta("hide_cents") === "1",
  };
}

// shortcut: amount fields stay with a dot. Hiding cents rounds the figure. The cents stay stored. Week start marks the payday strip.
export function saveDisplay(input: { date: string; number: string; weekStart: string; hideCents: boolean }): Display {
  ready();
  if (input.date !== "mdy" && input.date !== "dmy" && input.date !== "ymd") {
    throw new SpendableError("Not a choice.", "bad_display");
  }
  if (input.number !== "us" && input.number !== "eu") throw new SpendableError("Not a choice.", "bad_display");
  if (input.weekStart !== "0" && input.weekStart !== "1") throw new SpendableError("Not a choice.", "bad_display");
  store.setMeta("date_format", input.date);
  store.setMeta("number_format", input.number);
  store.setMeta("week_start", input.weekStart);
  store.setMeta("hide_cents", input.hideCents ? "1" : "0");
  return getDisplay();
}

export function getSettings(): Settings & Display {
  ready();
  return { ...store.readSettings(), ...getDisplay() };
}

export function amountsHidden(): boolean {
  ready();
  return store.getMeta("hide_amounts") === "1";
}

// shortcut: the pace chart still draws the shape, and amount inputs stay filled. The API still returns cents.
export function setAmountsHidden(on: boolean): void {
  ready();
  store.setMeta("hide_amounts", on ? "1" : "0");
}

export function needsOnboarding(): boolean {
  ready();
  return store.getMeta("onboarded") !== "1";
}

export function completeOnboarding(): void {
  ready();
  if (!store.getConnection()) {
    throw new SpendableError("Connect SimpleFIN before leaving setup.", "not_connected");
  }
  if (store.listAccounts().length === 0) {
    throw new SpendableError(
      "SimpleFIN did not return an account. Add a bank there, then sync again.",
      "no_accounts",
    );
  }
  store.setMeta("onboarded", "1");
}

export function connectionStatus() {
  ready();
  const connection = store.getConnection();
  return {
    connected: connection != null,
    demo: store.getMeta("demo") === "1",
    claimedAt: connection?.claimedAt ?? null,
    syncedAt: connection?.lastSyncAt ?? null,
    errors: connection?.errors ?? [],
    sync: readSyncSchedule(),
  };
}

function readSyncSchedule(): SyncSchedule {
  const hours = Number(store.getMeta("sync_hours", "12"));
  const at = store.getMeta("sync_at", "");
  return {
    on: store.getMeta("sync_on", "1") !== "0",
    everyHours: (SYNC_HOUR_CHOICES as readonly number[]).includes(hours) ? hours : 12,
    at: /^([01]\d|2[0-3]):[0-5]\d$/.test(at) ? at : "",
  };
}

export function saveSyncSchedule(patch: { on?: boolean; everyHours?: number; at?: string }): SyncSchedule {
  ready();
  const current = readSyncSchedule();
  const everyHours = patch.everyHours ?? current.everyHours;
  if (!(SYNC_HOUR_CHOICES as readonly number[]).includes(everyHours)) {
    throw new SpendableError("Not a choice.", "bad_sync");
  }
  let at = patch.at ?? current.at;
  if (at !== "") {
    const match = /^([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?$/.exec(at);
    if (!match) throw new SpendableError("Bad time.", "bad_sync");
    at = `${match[1]}:${match[2]}`;
  }
  store.setMeta("sync_on", (patch.on ?? current.on) ? "1" : "0");
  store.setMeta("sync_hours", String(everyHours));
  store.setMeta("sync_at", at);
  return readSyncSchedule();
}

export function getNotifyConfig(): NotifyConfig {
  ready();
  return parseNotifyConfig(store.getMeta("notify_config"));
}

export function saveNotifyConfig(patch: {
  on?: boolean;
  everyHours?: number;
  at?: string;
  template?: string;
  lastSentAt?: string | null;
  ntfy?: { on?: boolean; server?: string; topic?: string; token?: string };
  discord?: { on?: boolean; webhookUrl?: string };
}): NotifyConfig {
  ready();
  const current = getNotifyConfig();
  const next: NotifyConfig = {
    on: patch.on ?? current.on,
    everyHours: patch.everyHours ?? current.everyHours,
    at: patch.at ?? current.at,
    template: patch.template ?? current.template,
    lastSentAt: patch.lastSentAt !== undefined ? patch.lastSentAt : current.lastSentAt,
    ntfy: {
      on: patch.ntfy?.on ?? current.ntfy.on,
      server: patch.ntfy?.server ?? current.ntfy.server,
      topic: patch.ntfy?.topic ?? current.ntfy.topic,
      token: patch.ntfy?.token ?? current.ntfy.token,
    },
    discord: {
      on: patch.discord?.on ?? current.discord.on,
      webhookUrl: patch.discord?.webhookUrl ?? current.discord.webhookUrl,
    },
  };
  if (typeof next.template === "string") next.template = next.template.slice(0, 2000);
  validateNotifyPatch(next);
  store.setMeta("notify_config", JSON.stringify(next));
  return next;
}

export function buildNotifyValues(snapshot = getSnapshot()): Record<string, string> {
  ready();
  const settings = getSettings();
  const hidden = amountsHidden();
  const money = (cents: number) => formatMoney(cents, snapshot.currency, hidden, settings);
  const bankCents = snapshot.deposits.reduce((sum, account) => sum + account.ledgerCents, 0);
  const upcoming = snapshot.receipt.lines.find((line) => line.kind === "sub" && line.when);
  const recent = snapshot.recent
    .slice(0, 3)
    .map((txn) => `${txn.description} ${money(txn.amountCents)}`)
    .join("; ");
  return {
    spendable_amount: money(snapshot.spendableCents),
    current_balance: money(bankCents),
    upcoming_bill: upcoming ? `${upcoming.label} ${money(Math.abs(upcoming.cents))}` : "none",
    recent_transactions: recent || "none",
    days_until_payday: String(snapshot.daysUntilPayday),
    next_payday: snapshot.nextPayday,
    month_gap: money(snapshot.monthGapCents),
    buffer: money(settings.bufferCents),
  };
}

export function previewNotify(template?: string): string {
  ready();
  const config = getNotifyConfig();
  return renderNotifyTemplate(template ?? config.template, buildNotifyValues());
}

export async function sendNotify(options?: { force?: boolean; fetchImpl?: typeof fetch }): Promise<{
  sent: { ntfy: boolean; discord: boolean };
  body: string;
  skipped?: boolean;
}> {
  ready();
  const config = getNotifyConfig();
  if (!options?.force && !notifyIsDue(config)) {
    return { sent: { ntfy: false, discord: false }, body: "", skipped: true };
  }
  validateNotifyPatch(config);
  const body = renderNotifyTemplate(config.template, buildNotifyValues());
  const sent = await deliverNotify(config, body, options?.fetchImpl ?? fetch);
  const next = { ...config, lastSentAt: new Date().toISOString() };
  store.setMeta("notify_config", JSON.stringify(next));
  return { sent, body };
}

export function syncIsStale(syncedAt: string | null, now = Date.now()): boolean {
  return syncIsDue(syncedAt, { on: true, everyHours: SYNC_INTERVAL_MS / 3_600_000, at: "" }, now);
}

export { defaultNotifyConfig, notifyIsDue, type NotifyConfig };

export function listRules(): CategoryRule[] {
  ready();
  return store.listRules();
}

export type RuleInput = {
  id?: string;
  ord?: number;
  stage: string;
  field: string;
  op: string;
  value: string;
  action: string;
  actionValue: string;
};

function normalizeRule(input: RuleInput, index: number): MatchRule {
  if (input.stage !== "before" && input.stage !== "after") throw new SpendableError("Not a choice.", "bad_rule");
  if (!isRuleField(input.field)) throw new SpendableError("Not a choice.", "bad_rule");
  const ops: readonly string[] = RULE_FIELD_OPS[input.field];
  if (!ops.includes(input.op)) throw new SpendableError("Not a choice.", "bad_rule");
  const value = input.field === "amount" || input.field === "date" ? input.value.trim() : sanitizeLabel(input.value, 180);
  if (input.field === "date" && !isISODate(value)) throw new SpendableError("Bad date.", "bad_date");
  if (input.field === "amount") {
    try {
      decimalToCents(value);
    } catch {
      throw new SpendableError("Bad amount.", "bad_amount");
    }
  }
  if (input.op === "contains" && value.length < 2) throw new SpendableError("The match text needs at least two characters.", "bad_rule");
  if (!value) throw new SpendableError("Not a choice.", "bad_rule");
  const templated =
    Boolean(ruleSource(input.actionValue)) &&
    (input.action === "notes" ||
      input.action === "date" ||
      input.action === "amount" ||
      input.action === "payee" ||
      input.action === "description" ||
      input.action === "cleared");
  if (
    input.action !== "category" &&
    input.action !== "description" &&
    input.action !== "payee" &&
    input.action !== "notes" &&
    input.action !== "tag" &&
    input.action !== "date" &&
    input.action !== "amount" &&
    input.action !== "cleared"
  ) {
    throw new SpendableError("Not a choice.", "bad_rule");
  }
  const cap = input.action === "notes" ? 280 : input.action === "payee" ? 180 : input.action === "description" ? 280 : 40;
  const actionValue = templated ? `{{${ruleSource(input.actionValue)}}}` : sanitizeLabel(input.actionValue, cap);
  if (!actionValue) throw new SpendableError("Not a choice.", "bad_rule");
  if (!templated && input.action === "date" && !isISODate(actionValue)) throw new SpendableError("Bad date.", "bad_date");
  if (!templated && input.action === "amount") {
    try {
      decimalToCents(actionValue);
    } catch {
      throw new SpendableError("Bad amount.", "bad_amount");
    }
  }
  if (!templated && input.action === "cleared" && clearedFlag(actionValue) === null) {
    throw new SpendableError("Not a choice.", "bad_rule");
  }
  const id = sanitizeLabel(input.id ?? "", 80) || randomUUID();
  const ord = typeof input.ord === "number" && Number.isInteger(input.ord) ? input.ord : index;
  return {
    id,
    ord,
    stage: input.stage,
    field: input.field,
    op: input.op as RuleOp,
    value,
    action: input.action,
    actionValue,
  };
}

export function listMatchRules(): MatchRule[] {
  ready();
  return store.listMatchRules();
}

export function learnRules(): boolean {
  ready();
  return store.getMeta("learn_rules", "1") !== "0";
}

export function setLearnRules(on: boolean): void {
  ready();
  store.setMeta("learn_rules", on ? "1" : "0");
}

// shortcut: one exact "is" rule, appended. A rename does not add one. Clearing the category leaves the rule.
function writeCategoryRule(field: "imported_payee" | "payee", value: string, category: string): void {
  const cleaned = sanitizeLabel(value, 180);
  if (!cleaned) return;
  const rules = store.listMatchRules();
  const found = rules.find(
    (rule) =>
      rule.stage === "after" &&
      rule.field === field &&
      rule.op === "is" &&
      rule.action === "category" &&
      rule.value.toLowerCase() === cleaned.toLowerCase(),
  );
  if (found?.actionValue !== category) {
    const next = found
      ? rules.map((rule) => (rule.id === found.id ? { ...rule, actionValue: category } : rule))
      : [
          ...rules,
          normalizeRule(
            {
              stage: "after",
              field,
              op: "is",
              value: cleaned,
              action: "category",
              actionValue: category,
              ord: rules.reduce((max, rule) => Math.max(max, rule.ord), 0) + 1,
            },
            rules.length,
          ),
        ];
    store.replaceMatchRules(next);
  }
  store.applyMatchRules("after");
}

function learnMatch(field: "imported_payee" | "payee", value: string, category: string): void {
  if (store.getMeta("learn_rules", "1") === "0") return;
  writeCategoryRule(field, value, category);
}

export function rulePayee(name: string, category: string): void {
  ready();
  const current = store.getPayee(name);
  if (!current) throw new SpendableError("No payee with that name.", "not_found", 404);
  const cleaned = sanitizeLabel(category, 40);
  if (!cleaned) throw new SpendableError("A category needs a name.", "bad_category");
  store.withTransaction(() => {
    store.insertCategory(cleaned);
    if (store.writePayee(name, { favorite: current.favorite, category: cleaned }) === 0) {
      throw new SpendableError("No payee with that name.", "not_found", 404);
    }
    store.fillPayeeCategory(name);
    writeCategoryRule("payee", name, cleaned);
  });
}

export function saveRules(input: RuleInput[]): MatchRule[] {
  ready();
  const rules = input.map((rule, index) => normalizeRule(rule, index));
  const ids = new Set<string>();
  for (const rule of rules) {
    if (ids.has(rule.id)) throw new SpendableError("Not a choice.", "bad_rule");
    ids.add(rule.id);
  }
  store.withTransaction(() => {
    store.replaceMatchRules(rules);
    store.applyImportedRules();
  });
  return store.listMatchRules();
}

export function removeMatchRule(id: string): void {
  ready();
  if (!store.deleteMatchRule(id)) throw new SpendableError("No rule.", "not_found", 404);
}

// shortcut: one condition and one action, appended at the end. A learned rule gets the last ord.
export function addMatchRule(input: RuleInput): MatchRule {
  ready();
  const rules = store.listMatchRules();
  const next = [...rules, normalizeRule(input, rules.length)];
  store.withTransaction(() => {
    store.replaceMatchRules(next);
    store.applyImportedRules();
  });
  return next.at(-1)!;
}

function assertRole(role: string): Role {
  if (!ROLES.includes(role as Role)) throw new SpendableError("Unknown account role.", "bad_role");
  return role as Role;
}

function assertKind(kind: string): AccountKind {
  if (!isAccountKind(kind)) throw new SpendableError("Unknown account type.", "bad_kind");
  return kind;
}

function assertPayMode(mode: string): PayMode {
  if (!PAY_MODES.includes(mode as PayMode)) throw new SpendableError("Unknown card payment rule.", "bad_pay_mode");
  return mode as PayMode;
}

function assertDueDay(value: number | null): number | null {
  if (value == null) return null;
  if (!Number.isInteger(value) || value < 1 || value > 31) {
    throw new SpendableError("Due day has to be a day of the month, from 1 to 31.", "bad_due_day");
  }
  return value;
}

function assertCents(value: number, label: string, allowZero = false): number {
  if (!Number.isInteger(value) || value < (allowZero ? 0 : 1) || value > 100_000_000_00) {
    throw new SpendableError(`${label} is not a usable amount.`, "bad_amount");
  }
  return value;
}

function accountLabel(label: string | undefined, current: { name: string; label?: string }): string {
  const next = label == null ? (current.label ?? "") : sanitizeLabel(label, 80);
  return next === current.name ? "" : next;
}

export function updateAccount(
  id: string,
  patch: {
    role?: string;
    kind?: string;
    tracked?: boolean;
    dueDay?: number | null;
    payMode?: string;
    minimumCents?: number;
    label?: string;
    note?: string;
  },
): void {
  ready();
  const current = store.getAccount(id);
  if (!current) throw new SpendableError("No account with that id.", "not_found", 404);
  let role = current.role;
  let kind = current.kind ?? kindFromRole(current.role);
  if (patch.kind != null) {
    kind = assertKind(patch.kind);
    role = roleForKind(kind);
  } else if (patch.role != null) {
    role = assertRole(patch.role);
    kind = kindFromRole(role);
  }
  const next = {
    role,
    kind,
    tracked: patch.tracked == null ? current.tracked !== false : patch.tracked,
    dueDay: patch.dueDay === undefined ? current.dueDay : assertDueDay(patch.dueDay),
    payMode: patch.payMode == null ? current.payMode : assertPayMode(patch.payMode),
    minimumCents:
      patch.minimumCents == null ? current.minimumCents : assertCents(patch.minimumCents, "Minimum payment", true),
    label: accountLabel(patch.label, current),
    note: patch.note == null ? (current.note ?? "") : sanitizeLabel(patch.note, 280),
  };
  store.updateAccountRules(id, next);
}

function dueDayFromPosted(posted: number): number {
  const iso = posted > 0 ? postedToISO(posted) : null;
  const day = Number((iso ?? localISODate()).slice(8, 10));
  return Number.isInteger(day) && day >= 1 && day <= 31 ? day : 1;
}

export function saveTransactionDetails(input: {
  id: string;
  category: string | null;
  contains: string;
  remember: boolean;
  billable: boolean;
  recurring: boolean;
  note?: string;
  tags?: string;
  splits?: { category: string; amount: string }[];
}): void {
  ready();
  const txn = store.getTransaction(input.id);
  if (!txn) throw new SpendableError("No transaction with that id.", "not_found", 404);
  const wantsSplit = input.category === "__split";
  const parts = input.splits == null ? null : normalizeSplits(txn.amountCents, input.splits);
  const splitting = parts != null && parts.length > 0;
  if (wantsSplit && !splitting) throw new SpendableError("A split needs two parts.", "bad_split");
  const category = wantsSplit || splitting || input.category == null || input.category.trim() === "" ? null : sanitizeLabel(input.category, 40);
  const tags = input.tags == null ? null : parseTags(input.tags);
  const contains = normalizeContains(input.contains || txn.description);
  if (!splitting && input.remember && !category) {
    throw new SpendableError("Add a category before saving that rule.", "bad_category");
  }
  if ((input.remember || input.recurring) && contains.length < 2) {
    throw new SpendableError("The match text needs at least two characters.", "bad_rule");
  }
  if (input.recurring && txn.amountCents >= 0) {
    throw new SpendableError("A bill is money leaving the account.", "bad_bill");
  }
  store.withTransaction(() => {
    holdCharge(txn);
    if (store.setTransactionCategory(input.id, category) === 0) {
      throw new SpendableError("No transaction with that id.", "not_found", 404);
    }
    if (input.note != null && store.setTransactionNote(input.id, sanitizeLabel(input.note, 280)) === 0) {
      throw new SpendableError("No transaction with that id.", "not_found", 404);
    }
    if (tags != null) store.setTransactionTags(input.id, tags);
    if (parts) store.replaceSplits(input.id, parts);
    if (!splitting && category) learnMatch("imported_payee", txn.description, category);
    if (!splitting && input.remember && category) {
      store.upsertRule(contains, category, tags == null ? undefined : (tags[0] ?? ""));
      store.applyCategoryRules();
    } else if (!splitting && contains) {
      store.deleteRule(contains);
    }
    if (!input.billable || !contains) return;
    if (input.recurring) {
      store.upsertRecurringBill({
        matchText: contains,
        name: sanitizeLabel(txn.description, 80) || contains,
        amountCents: Math.abs(txn.amountCents),
        dueDay: dueDayFromPosted(txn.posted),
      });
      return;
    }
    store.deactivateRecurringBill(contains);
  });
}

export function createBill(input: { name: string; amountCents: number; dueDay: number }): { id: string } {
  ready();
  const name = sanitizeLabel(input.name, 80);
  if (!name) throw new SpendableError("A bill needs a name.", "bad_bill");
  const bill = {
    id: randomUUID(),
    name,
    amountCents: assertCents(input.amountCents, "Bill amount"),
    dueDay: assertDueDay(input.dueDay) ?? 1,
    active: true,
  };
  store.insertBill(bill);
  return { id: bill.id };
}

export function removeBill(id: string): void {
  ready();
  if (store.deleteBill(id) === 0) throw new SpendableError("No bill with that id.", "not_found", 404);
}

export function patchBill(
  id: string,
  patch: { active?: boolean },
): void {
  ready();
  const current = store.getBill(id);
  if (!current) throw new SpendableError("No bill with that id.", "not_found", 404);
  store.updateBill(id, { active: patch.active ?? current.active });
}

export function createProjection(input: {
  name: string;
  amountCents: number;
  dueDay: number;
  kind: string;
  matchText?: string;
}): { id: string } {
  ready();
  const name = sanitizeLabel(input.name, 80);
  if (!name) throw new SpendableError("A plan needs a name.", "bad_plan");
  if (!PLAN_KINDS.some(([id]) => id === input.kind)) throw new SpendableError("Not a choice.", "bad_plan");
  const dueDay = assertDueDay(input.dueDay);
  if (dueDay == null) throw new SpendableError("Due day has to be a day of the month, from 1 to 31.", "bad_due_day");
  const plan = {
    id: randomUUID(),
    name,
    amountCents: assertCents(input.amountCents, "Amount"),
    dueDay,
    kind: input.kind as PlanKind,
    matchText: sanitizeLabel(input.matchText ?? "", 80),
  };
  store.insertProjection(plan);
  return { id: plan.id };
}

export function removeProjection(id: string): void {
  ready();
  if (store.deleteProjection(id) === 0) throw new SpendableError("No plan with that id.", "not_found", 404);
}

export function listCategories(): Category[] {
  ready();
  return store.listCategories();
}

export function createCategory(name: string): void {
  ready();
  const cleaned = sanitizeLabel(name, 40);
  if (!cleaned) throw new SpendableError("A category needs a name.", "bad_category");
  store.insertCategory(cleaned);
}

export function updateCategory(
  name: string,
  patch: { name?: string; group?: string; note?: string; hidden?: boolean },
): void {
  ready();
  const current = store.getCategory(name);
  if (!current) throw new SpendableError("No category with that name.", "not_found", 404);
  const nextName = patch.name == null ? name : sanitizeLabel(patch.name, 40);
  if (!nextName) throw new SpendableError("A category needs a name.", "bad_category");
  const group = patch.group == null ? current.group : sanitizeLabel(patch.group, 40);
  const note = patch.note == null ? current.note : sanitizeLabel(patch.note, 280);
  const hidden = patch.hidden == null ? current.hidden : patch.hidden;
  store.withTransaction(() => {
    if (nextName !== name) store.renameCategory(name, nextName);
    if (store.writeCategory(nextName, { group, note, hidden }) === 0) {
      throw new SpendableError("No category with that name.", "not_found", 404);
    }
  });
}

export function mergeCategory(from: string, into: string): void {
  ready();
  if (from === into) throw new SpendableError("Pick another category.", "bad_category");
  if (!store.getCategory(from) || !store.getCategory(into)) {
    throw new SpendableError("No category with that name.", "not_found", 404);
  }
  store.withTransaction(() => store.retargetCategory(from, into));
}

export function removeCategory(name: string): void {
  ready();
  store.withTransaction(() => {
    if (store.forgetCategory(name) === 0) throw new SpendableError("No category with that name.", "not_found", 404);
  });
}

export function listPayees(): Payee[] {
  ready();
  return store.listPayees();
}

export function updatePayee(name: string, patch: { name?: string; favorite?: boolean; category?: string }): void {
  ready();
  const current = store.getPayee(name);
  if (!current) throw new SpendableError("No payee with that name.", "not_found", 404);
  const nextName = patch.name == null ? name : sanitizeLabel(patch.name, 180);
  if (!nextName) throw new SpendableError("A payee needs a name.", "bad_payee");
  const favorite = patch.favorite == null ? current.favorite : patch.favorite;
  const category = patch.category == null ? current.category : sanitizeLabel(patch.category, 40);
  store.withTransaction(() => {
    if (nextName !== name) store.renamePayee(name, nextName);
    if (store.writePayee(nextName, { favorite, category }) === 0) {
      throw new SpendableError("No payee with that name.", "not_found", 404);
    }
    if (category) {
      store.insertCategory(category);
      store.fillPayeeCategory(nextName);
      learnMatch("payee", nextName, category);
    }
  });
}

export function mergePayee(from: string, into: string): void {
  ready();
  if (from === into) throw new SpendableError("Pick another payee.", "bad_payee");
  if (!store.getPayee(from) || !store.getPayee(into)) {
    throw new SpendableError("No payee with that name.", "not_found", 404);
  }
  store.withTransaction(() => store.retargetPayee(from, into));
}

function normalizeSplits(
  parentCents: number,
  parts: { category: string; amount: string }[],
): { category: string; amountCents: number }[] {
  const filled = parts.filter((part) => part.category.trim() !== "" || part.amount.trim() !== "");
  if (filled.length === 0) return [];
  if (filled.length < 2) throw new SpendableError("A split needs two parts.", "bad_split");
  if (parentCents === 0) throw new SpendableError("The parts do not add up.", "bad_split");
  const sign = parentCents < 0 ? -1 : 1;
  const rows = filled.map((part) => {
    const category = sanitizeLabel(part.category, 40);
    if (!category) throw new SpendableError("A split needs a category.", "bad_split");
    const cents = dollarsToCents(part.amount, "Amount");
    if (cents === 0) throw new SpendableError("A split part needs an amount.", "bad_split");
    return { category, amountCents: sign * Math.abs(cents) };
  });
  if (rows.reduce((total, row) => total + row.amountCents, 0) !== parentCents) {
    throw new SpendableError("The parts do not add up.", "bad_split");
  }
  return rows;
}

// shortcut: one charge edit. A rule, a bill, or a rename stays. A second edit replaces this one.
function holdCharge(txn: { id: string; description: string; category: string | null; note?: string; tags?: string[]; splits?: { category: string; amountCents: number }[] }): void {
  store.setMeta(
    "undo",
    JSON.stringify({
      id: txn.id,
      description: txn.description,
      category: txn.category,
      note: txn.note ?? "",
      tags: txn.tags ?? [],
      splits: txn.splits ?? [],
    }),
  );
}

export function canUndo(): boolean {
  ready();
  return store.getMeta("undo") !== "";
}

export function undoEdit(): void {
  ready();
  const raw = store.getMeta("undo");
  if (!raw) throw new SpendableError("Nothing to undo.", "no_undo");
  let saved: { id?: string; description?: string; category?: string | null; note?: string; tags?: string[]; splits?: { category: string; amountCents: number }[] };
  try {
    saved = JSON.parse(raw) as typeof saved;
  } catch {
    store.setMeta("undo", "");
    throw new SpendableError("Nothing to undo.", "no_undo");
  }
  if (!saved.id || !store.getTransaction(saved.id)) {
    store.setMeta("undo", "");
    throw new SpendableError("Nothing to undo.", "no_undo");
  }
  const id = saved.id;
  store.withTransaction(() => {
    if (saved.description != null) store.setTransactionDescription(id, saved.description);
    store.setTransactionCategory(id, saved.category ?? null);
    store.setTransactionNote(id, saved.note ?? "");
    store.setTransactionTags(id, Array.isArray(saved.tags) ? saved.tags : []);
    store.replaceSplits(id, Array.isArray(saved.splits) ? saved.splits : []);
    store.setMeta("undo", "");
  });
}

export function editCharge(
  id: string,
  patch: { category?: string | null; note?: string; tags?: string; splits?: { category: string; amount: string }[]; description?: string },
): void {
  ready();
  const txn = store.getTransaction(id);
  if (!txn) throw new SpendableError("No transaction with that id.", "not_found", 404);
  const parts = patch.splits == null ? null : normalizeSplits(txn.amountCents, patch.splits);
  store.withTransaction(() => {
    holdCharge(txn);
    if (parts) {
      store.replaceSplits(id, parts);
      if (parts.length > 0) store.setTransactionCategory(id, null);
    } else if (patch.category !== undefined) {
      const cleaned = patch.category == null || patch.category.trim() === "" ? null : sanitizeLabel(patch.category, 40);
      if (store.setTransactionCategory(id, cleaned) === 0) {
        throw new SpendableError("No transaction with that id.", "not_found", 404);
      }
      if (cleaned) learnMatch("imported_payee", txn.description, cleaned);
    }
    if (patch.description != null && store.setTransactionDescription(id, sanitizeLabel(patch.description, 280)) === 0) {
      throw new SpendableError("No transaction with that id.", "not_found", 404);
    }
    if (patch.note != null && store.setTransactionNote(id, sanitizeLabel(patch.note, 280)) === 0) {
      throw new SpendableError("No transaction with that id.", "not_found", 404);
    }
    if (patch.tags != null) store.setTransactionTags(id, parseTags(patch.tags));
  });
}

export function setSplits(id: string, parts: { category: string; amount: string }[]): void {
  ready();
  const txn = store.getTransaction(id);
  if (!txn) throw new SpendableError("No transaction with that id.", "not_found", 404);
  const rows = normalizeSplits(txn.amountCents, parts);
  store.withTransaction(() => {
    holdCharge(txn);
    store.replaceSplits(id, rows);
    if (rows.length > 0) store.setTransactionCategory(id, null);
  });
}

export function setCategory(id: string, category: string | null): void {
  ready();
  const txn = store.getTransaction(id);
  if (!txn) throw new SpendableError("No transaction with that id.", "not_found", 404);
  const cleaned = category == null || category.trim() === "" ? null : sanitizeLabel(category, 40);
  holdCharge(txn);
  if (store.setTransactionCategory(id, cleaned) === 0) {
    throw new SpendableError("No transaction with that id.", "not_found", 404);
  }
  if (cleaned) learnMatch("imported_payee", txn.description, cleaned);
}

export function setNote(id: string, note: string): void {
  ready();
  const txn = store.getTransaction(id);
  if (!txn) throw new SpendableError("No transaction with that id.", "not_found", 404);
  holdCharge(txn);
  if (store.setTransactionNote(id, sanitizeLabel(note, 280)) === 0) {
    throw new SpendableError("No transaction with that id.", "not_found", 404);
  }
}

export function setTags(id: string, tags: string): void {
  ready();
  const txn = store.getTransaction(id);
  if (!txn) throw new SpendableError("No transaction with that id.", "not_found", 404);
  holdCharge(txn);
  store.setTransactionTags(id, parseTags(tags));
}

export function setDescription(id: string, description: string): void {
  ready();
  const txn = store.getTransaction(id);
  if (!txn) throw new SpendableError("No transaction with that id.", "not_found", 404);
  holdCharge(txn);
  const cleaned = sanitizeLabel(description, 280);
  if (store.setTransactionDescription(id, cleaned) === 0) {
    throw new SpendableError("No transaction with that id.", "not_found", 404);
  }
}

function pickedIds(ids: string[]): string[] {
  const unique = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
  if (unique.length < 2) throw new SpendableError("Select two charges.", "bad_batch");
  return unique;
}

function chargesFor(ids: string[]): Transaction[] {
  return ids.map((id) => {
    const txn = store.getTransaction(id);
    if (!txn) throw new SpendableError("No transaction with that id.", "not_found", 404);
    return txn;
  });
}

// shortcut: one category, or a copy. Neither writes the balance. Undo still covers one charge, not the batch.
// Batch size: accepts 2+ unique IDs (via pickedIds dedup). For single transactions use editCharge/patch_transactions_id.
/**
 * Set a category on multiple charges at once.
 * @param ids - Array of transaction IDs (minimum 2, duplicates removed)
 * @param category - Category name to set, or null to clear the category
 */
export function editCharges(ids: string[], category: string | null): void {
  ready();
  const rows = chargesFor(pickedIds(ids));
  const cleaned = category == null || category.trim() === "" ? null : sanitizeLabel(category, 40);
  store.withTransaction(() => {
    for (const txn of rows) store.setTransactionCategory(txn.id, cleaned);
  });
}

/**
 * Duplicate charges with given IDs. Copies category, note, tags, and splits.
 * @param ids - Array of transaction IDs to duplicate (minimum 2)
 * @returns Array of new transaction IDs matching the originals
 */
export function copyCharges(ids: string[]): string[] {
  ready();
  const rows = chargesFor(pickedIds(ids));
  const created: string[] = [];
  store.withTransaction(() => {
    for (const txn of rows) {
      const copyId = `copy_${randomUUID()}`;
      store.insertTransaction({
        id: copyId,
        accountId: txn.accountId,
        posted: txn.posted,
        amountCents: txn.amountCents,
        description: txn.description,
        pending: txn.pending,
        category: txn.category,
      });
      store.setTransactionNote(copyId, txn.note ?? "");
      store.setTransactionTags(copyId, txn.tags ?? []);
      store.replaceSplits(copyId, txn.splits ?? []);
      if (txn.cleared) store.setTransactionCleared(copyId, true);
      created.push(copyId);
    }
  });
  return created;
}

// shortcut: two charges. A blank field is filled from the other. The bank row stays when the other is a copy. The amount stays. A deleted bank row comes back on sync.
/**
 * Merge two charges into one, preserving uncopied fields (category, note, tags, cleared).
 * @param ids - Exactly 2 transaction IDs on the same account
 * @returns The ID of the surviving charge
 */
export function mergeCharges(ids: string[]): string {
  ready();
  const unique = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
  if (unique.length !== 2) throw new SpendableError("Select two charges.", "bad_batch");
  const [first, second] = chargesFor(unique);
  if (first.accountId !== second.accountId) throw new SpendableError("Those charges are on different accounts.", "bad_batch");
  const keep = first.id.startsWith("copy_") && !second.id.startsWith("copy_") ? second : first;
  const drop = keep.id === first.id ? second : first;
  store.withTransaction(() => {
    const splits = drop.splits ?? [];
    const sum = splits.reduce((total, part) => total + part.amountCents, 0);
    if ((keep.splits ?? []).length === 0 && splits.length >= 2 && sum === keep.amountCents) {
      store.replaceSplits(keep.id, splits);
      store.setTransactionCategory(keep.id, null);
    } else if (!keep.category && (keep.splits ?? []).length === 0 && drop.category) {
      store.setTransactionCategory(keep.id, drop.category);
    }
    if (!(keep.note ?? "").trim() && (drop.note ?? "").trim()) store.setTransactionNote(keep.id, drop.note ?? "");
    if ((keep.tags ?? []).length === 0 && (drop.tags ?? []).length > 0) store.setTransactionTags(keep.id, (drop.tags ?? []).slice(0, 8));
    if (!keep.cleared && drop.cleared) store.setTransactionCleared(keep.id, true);
    store.deleteTransaction(drop.id);
  });
  return keep.id;
}

// shortcut: eight labels, comma-separated. The description rule stores the first. A match rule adds one tag and leaves the rest.
function parseTags(input: string): string[] {
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const part of input.split(",")) {
    const name = sanitizeLabel(part, 40);
    const key = name.toLowerCase();
    if (!name || seen.has(key)) continue;
    seen.add(key);
    tags.push(name);
    if (tags.length === 8) break;
  }
  return tags;
}

export function updateSettings(patch: {
  paydayFrequency?: string;
  paydayAnchor?: string;
  paydayDays?: string;
  bufferCents?: number;
}): Settings {
  ready();
  const current = store.readSettings();
  const paydayFrequency = patch.paydayFrequency == null ? current.paydayFrequency : patch.paydayFrequency;
  if (!FREQUENCIES.includes(paydayFrequency as PaydayFrequency)) {
    throw new SpendableError("Payday can be weekly, biweekly, monthly, or days of the month.", "bad_payday");
  }
  const paydayAnchor = patch.paydayAnchor ?? current.paydayAnchor;
  if (!isISODate(paydayAnchor)) throw new SpendableError("Payday anchor should be YYYY-MM-DD.", "bad_date");
  const paydayDays = patch.paydayDays == null ? (current.paydayDays ?? []) : parsePaydayDays(patch.paydayDays);
  if (paydayFrequency === "days" && paydayDays.length === 0) {
    throw new SpendableError("Name the days, like 15 and 25.", "bad_payday");
  }
  const bufferCents = patch.bufferCents == null ? current.bufferCents : assertCents(patch.bufferCents, "Buffer", true);
  const settings: Settings = {
    paydayFrequency: paydayFrequency as PaydayFrequency,
    paydayAnchor,
    paydayDays,
    bufferCents,
  };
  store.writeSettings(settings);
  return settings;
}

export function dollarsToCents(input: string, label: string): number {
  try {
    return decimalToCents(input.trim());
  } catch {
    throw new SpendableError(`${label} should look like 42.50.`, "bad_amount");
  }
}

function syncStart(lastSyncAt: string | null): number {
  const now = Math.floor(Date.now() / 1000);
  // 89 days: a 90-day window makes the bridge return an error.
  const earliest = now - 89 * 86_400;
  if (!lastSyncAt) return earliest;
  const last = Math.floor(Date.parse(lastSyncAt) / 1000);
  if (!Number.isFinite(last)) return earliest;
  return Math.max(earliest, last - 5 * 86_400);
}

function applyAccountSet(
  result: Awaited<ReturnType<typeof fetchAccountSet>>,
  syncedAt: string,
  fresh: boolean,
): { syncedAt: string; accounts: number; errors: string[] } {
  store.withTransaction(() => {
    if (fresh) store.clearCopiedLedger();
    for (const remote of result.accounts) {
      const existing = store.getAccount(remote.id);
      const kept = mergeBankAccount(existing, remote.name);
      const kind = existing?.kind && isAccountKind(existing.kind) ? existing.kind : inferKind(remote.name);
      store.upsertSyncedAccount({
        id: remote.id,
        name: remote.name,
        orgName: remote.orgName,
        currency: remote.currency,
        balanceCents: remote.balanceCents,
        availableCents: remote.availableCents,
        balanceDate: remote.balanceDate,
        ...kept,
        role: existing ? kept.role : roleForKind(kind),
        kind,
        tracked: existing ? existing.tracked !== false : true,
      });
      const hands = store.listTransactions().filter((row) => row.accountId === remote.id && row.id.startsWith("import_"));
      const used = new Set<string>();
      for (const txn of remote.transactions) {
        if (takeBankDate(hands, used, txn)) continue;
        store.upsertSyncedTransaction({
          id: txn.id,
          accountId: remote.id,
          posted: txn.posted,
          amountCents: txn.amountCents,
          description: txn.description,
          pending: txn.pending,
        });
      }
    }
    store.applyImportedRules();
    store.applyCategoryRules();
    store.markSynced(syncedAt, result.errors);
  });
  return { syncedAt, accounts: result.accounts.length, errors: result.errors };
}

async function pullAccounts(accessUrl: string, since: number): Promise<Awaited<ReturnType<typeof fetchAccountSet>>> {
  try {
    return await fetchAccountSet(accessUrl, since);
  } catch (error) {
    console.error(scrubSecrets(error instanceof Error ? error.stack ?? error.message : String(error)));
    throw error;
  }
}

export async function sync(): Promise<{ syncedAt: string; accounts: number; errors: string[] }> {
  ready();
  const connection = store.getConnection();
  if (!connection) throw new SpendableError("Connect a bank before syncing.", "not_connected");
  const result = await pullAccounts(connection.accessUrl, syncStart(connection.lastSyncAt));
  return applyAccountSet(result, new Date().toISOString(), false);
}

// shortcut: hand notes, tags, splits, and copies go with the dropped charges. An account the bank omits stays at zero.
export async function resetSync(): Promise<{ syncedAt: string; accounts: number; errors: string[] }> {
  ready();
  const connection = store.getConnection();
  if (!connection) throw new SpendableError("Connect a bank before syncing.", "not_connected");
  const result = await pullAccounts(connection.accessUrl, syncStart(null));
  return applyAccountSet(result, new Date().toISOString(), true);
}

export async function connect(setupToken: string): Promise<{ syncedAt: string; accounts: number; errors: string[] }> {
  ready();
  let accessUrl: string;
  try {
    accessUrl = await claimAccessUrl(setupToken);
  } catch (error) {
    console.error(scrubSecrets(error instanceof Error ? error.message : String(error)));
    throw error;
  }
  const wasDemo = store.getMeta("demo") === "1";
  store.withTransaction(() => {
    if (wasDemo) {
      store.wipeFinancialRows();
      store.setMeta("demo", "0");
    }
    store.saveConnection(accessUrl, new Date().toISOString());
  });
  return sync();
}

export function disconnect(): void {
  ready();
  store.deleteConnection();
}

export function restoreDemo(): void {
  ready();
  store.withTransaction(() => {
    store.wipeFinancialRows();
    store.seedDemo();
    store.setMeta("initialized", "1");
  });
}
