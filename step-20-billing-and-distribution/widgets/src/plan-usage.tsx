// The plan and usage screen (get_my_plan). It only SHOWS: the plan, this month's usage and what is left. There is no
// checkout in here and no card field. To upgrade, the person asks their assistant, which opens Stripe's own page.
import { useWidget } from "./lib";
import { Panel, Progress, StatusBadge } from "./ui";

interface PlanData {
  plan: string;
  plan_label: string;
  status: string;
  background_work: boolean;
  month: string;
  used: number;
  limit: number;
  remaining: number;
  resets_on: string;
  can_upgrade: boolean;
  upgrade_url: string;
}

export function PlanUsage() {
  const { data, error } = useWidget<PlanData>("stockroom-plan-usage");
  if (error) return <p className="error" role="alert">{error}</p>;
  if (!data) return <p className="muted">Loading your plan…</p>;
  const nearLimit = data.limit > 0 && data.used / data.limit >= 0.8;
  return (
    <main aria-label="Plan and usage">
      <h1>{data.plan_label} plan</h1>
      <p role="status"><StatusBadge status={data.status === "none" ? "free" : data.status} /></p>
      <p><strong>{data.used.toLocaleString()}</strong> calls used · <strong>{data.remaining.toLocaleString()}</strong> left in {data.month}</p>
      <Panel title="This month" note={`Counted in UTC. The count starts again on ${data.resets_on}.`}>
        <Progress done={data.used} total={data.limit} label="Calls used this month" />
        {nearLimit && <p className="error" role="alert">{data.remaining === 0 ? "The monthly limit is reached." : "You are close to the monthly limit."}</p>}
      </Panel>
      <Panel title="Included">
        <p>Bulk order imports and sales reports: <strong>{data.background_work ? "included" : "not included"}</strong>.</p>
      </Panel>
      {data.can_upgrade ? (
        <p className="muted note">To upgrade, ask your assistant: “Upgrade our plan to Pro.” Payment happens on Stripe's own page, not here. <a href={data.upgrade_url} target="_blank" rel="noreferrer noopener">About the plans</a></p>
      ) : (
        <p className="muted note">Only a company admin can upgrade the plan.</p>
      )}
    </main>
  );
}
