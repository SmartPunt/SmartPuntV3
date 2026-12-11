import {
  runControlledTransactionalRefreshAction,
} from "@/lib/actions";

export const dynamic = "force-dynamic";

export default function TransactionalRefreshTestPage() {
  async function executeTest() {
    "use server";

    await runControlledTransactionalRefreshAction();
  }

  return (
    <main className="mx-auto max-w-xl space-y-6 p-6">
      <h1 className="text-2xl font-bold">
        Controlled Transactional Refresh
      </h1>

      <div className="space-y-2 rounded-lg border p-4">
        <p>Cranbourne — Race 8</p>
        <p>SmartPunt Race ID: 11579</p>
        <p>11 December 2026</p>
        <p>Scheduled start: 6:45 pm Perth</p>
      </div>

      <p>
        This test recalculates and saves the existing
        race predictions without changing the field
        or track condition.
      </p>

      <form action={executeTest}>
        <button
          type="submit"
          className="rounded-lg bg-blue-700 px-5 py-3 font-semibold text-white"
        >
          Execute Controlled Refresh
        </button>
      </form>
    </main>
  );
}
