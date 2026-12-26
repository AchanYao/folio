import type { CatalogProject, PaseoCatalog } from "../domain/ports/paseo.js";
import { redactSensitiveText } from "../redact.js";
import { completeCatalogProjects } from "./official.js";

export function redactCatalogProjects(projects: CatalogProject[], secrets: readonly string[]): CatalogProject[] {
  return projects.map((project) => ({ ...project, name: redactSensitiveText(project.name, secrets) }));
}

export function redactCatalog(catalog: PaseoCatalog, secrets: readonly string[]): PaseoCatalog {
  return {
    ...catalog,
    projects: redactCatalogProjects(completeCatalogProjects(catalog), secrets),
    providers: catalog.providers.map((item) => ({
      ...item,
      status: redactSensitiveText(item.status, secrets),
      ...(item.error !== undefined ? { error: item.error == null ? null : redactSensitiveText(item.error, secrets) } : {}),
      ...(item.message !== undefined ? { message: item.message == null ? null : redactSensitiveText(item.message, secrets) } : {}),
    })),
    ...(catalog.profiles !== undefined ? {
      profiles: catalog.profiles.map((profile) => ({ ...profile, name: redactSensitiveText(profile.name, secrets) })),
    } : {}),
  };
}
