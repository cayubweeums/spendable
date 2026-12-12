import { saveNotifications, saveSettings, sendNotifyNow } from "../../actions";
import { MenuSelect } from "@/components/menu-select";
import { NotifyScheduleFields } from "@/components/notify-schedule";
import { NotifyTemplate } from "@/components/notify-template";
import { PendingNote } from "@/components/pending-note";
import { ReadFlash } from "@/components/read-flash";
import { SubmitButton } from "@/components/submit-button";
import { buildNotifyValues, getNotifyConfig, getSettings, previewNotify } from "@/core/service";

export default async function SettingsPage({
  searchParams,
}: {
  searchParams: Promise<{ notice?: string }>;
}) {
  const query = await searchParams;
  const settings = getSettings();
  const notify = getNotifyConfig();
  const preview = previewNotify();
  const values = buildNotifyValues();

  return (
    <>
      <ReadFlash notice={query.notice} warnings={[]} stamp={null} />
      <h1 className="question">Settings</h1>
      <p className="page-intro">Payday, how figures look, and where notices go.</p>

      <section className="section">
        <h2>Payday and buffer</h2>
        <form action={saveSettings} className="stack">
          <div className="row">
            <label>
              How often you get paid
              <MenuSelect
                name="frequency"
                defaultValue={settings.paydayFrequency}
                label="How often you get paid"
                options={[
                  ["weekly", "Weekly"],
                  ["biweekly", "Every two weeks"],
                  ["monthly", "Monthly"],
                  ["days", "Days of the month"],
                ]}
              />
            </label>
            <label>
              A payday you remember
              <input type="date" name="anchor" defaultValue={settings.paydayAnchor} required />
            </label>
            <label>
              Days
              <input name="days" defaultValue={(settings.paydayDays ?? []).join(", ")} placeholder="15, 25" maxLength={40} />
            </label>
            <label>
              Buffer
              <input name="buffer" inputMode="decimal" defaultValue={(settings.bufferCents / 100).toFixed(2)} />
            </label>
          </div>

          <h2>Figures</h2>
          <div className="row">
            <label>
              Date
              <MenuSelect
                name="date"
                defaultValue={settings.date}
                label="Date"
                options={[
                  ["mdy", "Oct 28"],
                  ["dmy", "28 Oct"],
                  ["ymd", "2026-10-28"],
                ]}
              />
            </label>
            <label>
              Number
              <MenuSelect
                name="number"
                defaultValue={settings.number}
                label="Number"
                options={[
                  ["us", "1,234.56"],
                  ["eu", "1.234,56"],
                ]}
              />
            </label>
            <label>
              Week
              <MenuSelect
                name="week"
                defaultValue={String(settings.weekStart)}
                label="Week"
                options={[
                  ["0", "Sunday"],
                  ["1", "Monday"],
                ]}
              />
            </label>
            <label className="check">
              <input type="checkbox" name="cents" value="1" defaultChecked={!settings.hideCents} />
              Cents
            </label>
          </div>
          <PendingNote>Updating the answer.</PendingNote>
          <SubmitButton pending="Updating…">Update the answer</SubmitButton>
        </form>
      </section>

      <section className="section stack">
        <h2>Notifications</h2>
        <p>Build a short message with chips, then send it through ntfy or Discord.</p>
        <form action={saveNotifications} className="stack">
          <NotifyTemplate template={notify.template} preview={preview} values={values} />
          <NotifyScheduleFields on={notify.on} everyHours={notify.everyHours} at={notify.at} />

          <div className="settings-group stack">
            <h3>ntfy</h3>
            <div className="row">
              <label className="check">
                <input type="checkbox" name="ntfyOn" value="1" defaultChecked={notify.ntfy.on} />
                On
              </label>
              <label>
                Server
                <input name="ntfyServer" defaultValue={notify.ntfy.server} spellCheck={false} autoComplete="off" />
              </label>
              <label>
                Topic
                <input name="ntfyTopic" defaultValue={notify.ntfy.topic} spellCheck={false} autoComplete="off" />
              </label>
              <label>
                Token
                <input
                  name="ntfyToken"
                  type="password"
                  defaultValue={notify.ntfy.token}
                  spellCheck={false}
                  autoComplete="off"
                />
              </label>
            </div>
          </div>

          <div className="settings-group stack">
            <h3>Discord</h3>
            <div className="row">
              <label className="check">
                <input type="checkbox" name="discordOn" value="1" defaultChecked={notify.discord.on} />
                On
              </label>
              <label className="grow">
                Webhook URL
                <input
                  name="discordWebhook"
                  defaultValue={notify.discord.webhookUrl}
                  spellCheck={false}
                  autoComplete="off"
                />
              </label>
            </div>
          </div>

          <PendingNote>Saving notification settings.</PendingNote>
          <SubmitButton pending="Saving…">Save notifications</SubmitButton>
        </form>

        <form action={sendNotifyNow}>
          <SubmitButton pending="Sending…">Send now</SubmitButton>
        </form>
      </section>
    </>
  );
}
