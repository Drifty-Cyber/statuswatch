import { inputClass, labelClass } from "@/components/ui";
import type { Monitor } from "@/lib/types";

/**
 * Plain form fields (no client JS). Fields for other monitor types are ignored
 * by the server action, so one form serves all three types. `intervals` lists what this
 * deployment can keep up with (ADR 0009).
 */
export function MonitorFields({ monitor, intervals }: { monitor?: Monitor; intervals: number[] }) {
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <label className={labelClass}>
        Name
        <input name="name" required maxLength={120} defaultValue={monitor?.name} className={inputClass} />
      </label>
      <label className={labelClass}>
        Type
        <select name="type" defaultValue={monitor?.type ?? "http"} className={inputClass}>
          <option value="http">HTTP(S)</option>
          <option value="keyword">Keyword</option>
          <option value="tcp">TCP port</option>
        </select>
      </label>
      <label className={`${labelClass} sm:col-span-2`}>
        URL (HTTP and keyword)
        <input name="url" type="url" maxLength={2048} placeholder="https://example.com/health" defaultValue={monitor?.url ?? ""} className={inputClass} />
      </label>
      <label className={labelClass}>
        Keyword (keyword monitors)
        <input name="keyword" maxLength={200} defaultValue={monitor?.keyword ?? ""} className={inputClass} />
      </label>
      <label className={labelClass}>
        Keyword must be
        <select name="keyword_mode" defaultValue={monitor?.keyword_mode ?? "present"} className={inputClass}>
          <option value="present">Present</option>
          <option value="absent">Absent</option>
        </select>
      </label>
      <label className={labelClass}>
        Host (TCP)
        <input name="host" maxLength={253} placeholder="db.example.com" defaultValue={monitor?.host ?? ""} className={inputClass} />
      </label>
      <label className={labelClass}>
        Port (TCP)
        <input name="port" type="number" min={1} max={65535} defaultValue={monitor?.port ?? ""} className={inputClass} />
      </label>
      <label className={labelClass}>
        Method (HTTP)
        <select name="method" defaultValue={monitor?.method ?? "GET"} className={inputClass}>
          <option value="GET">GET</option>
          <option value="HEAD">HEAD</option>
        </select>
      </label>
      <div className="grid grid-cols-2 gap-2">
        <label className={labelClass}>
          Expected status from
          <input name="expected_status_min" type="number" min={100} max={599} defaultValue={monitor?.expected_status_min ?? 200} className={inputClass} />
        </label>
        <label className={labelClass}>
          to
          <input name="expected_status_max" type="number" min={100} max={599} defaultValue={monitor?.expected_status_max ?? 299} className={inputClass} />
        </label>
      </div>
      <label className={labelClass}>
        Check every
        <select name="interval_seconds" defaultValue={String(monitor?.interval_seconds ?? 60)} className={inputClass}>
          {intervals.map((seconds) => (
            <option key={seconds} value={seconds}>
              {seconds} seconds
            </option>
          ))}
        </select>
        {intervals.includes(30) ? null : <span className="text-xs font-normal text-muted">60 seconds is the shortest interval on this deployment.</span>}
      </label>
      <label className={labelClass}>
        Timeout (seconds)
        <input name="timeout_seconds" type="number" min={1} max={25} defaultValue={monitor?.timeout_seconds ?? 10} className={inputClass} />
      </label>
      <label className={labelClass}>
        Failures before an incident
        <input name="failure_threshold" type="number" min={1} max={10} defaultValue={monitor?.failure_threshold ?? 2} className={inputClass} />
      </label>
      <label className={labelClass}>
        Successes before recovery
        <input name="recovery_threshold" type="number" min={1} max={10} defaultValue={monitor?.recovery_threshold ?? 2} className={inputClass} />
      </label>
      <label className="flex items-center gap-2 text-sm">
        <input name="is_public" type="checkbox" defaultChecked={monitor?.is_public ?? true} />
        Show on the public status page
      </label>
    </div>
  );
}
