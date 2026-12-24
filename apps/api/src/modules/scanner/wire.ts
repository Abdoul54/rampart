import type { AgentsWiring } from "../agents/wire.ts";
import type { EnvironmentService } from "../environments/service.ts";
import type { ScannerService } from "./service.ts";

/**
 * Scans of the images on an agent's host wait for its tunnel, and go when the
 * agent is revoked or its environment deleted. Shared by the server and the
 * test harness.
 */
export function connectScannerToAgents(scanner: ScannerService, wiring: AgentsWiring, environments: EnvironmentService): void {
  const { tunnels, agents } = wiring;
  scanner.agentLink = (envId) => tunnels.connected(envId);
  scanner.agentRevoked = (envId) => agents.revoked(envId);
  wiring.onTunnelChange = () => scanner.agentChanged();
  agents.dropScans = (envId) => scanner.dropEnvironment(envId);
  environments.onRemoved.push((row) => void scanner.dropEnvironment(row.id));
}
