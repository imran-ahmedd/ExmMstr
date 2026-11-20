// Every URL that has no dedicated Next.js route is handled here by the legacy single-page app (its own router decides what to show,
// including the 404 screen). New server-rendered routes are added as sibling folders and win over this catch-all automatically.
import LegacyHost from '../LegacyHost.jsx';

export default function Page() {
  return <LegacyHost />;
}
