let integration = false

// Each Vitest entry selects its population before importing the shared registrations.
export function setPilotSuiteIntegration(value: boolean) { integration = value }
export function pilotSuiteIntegration() { return integration }
