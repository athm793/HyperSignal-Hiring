// The name given to the public registries (SEC, certificate logs, layoff lists), which ask callers to
// say who they are. SEC in particular asks for a way to reach you: set CONTACT_EMAIL to your own.
const contact = process.env.CONTACT_EMAIL?.trim();
export const CLIENT_UA = `HyperSignal-Hiring/1.0${contact ? ` (${contact})` : ""}`;
