import pkg from "../../package.json" with { type: "json" };

export const PROJECT_REPOSITORY_URL = pkg.repository.url;
export const PROJECT_VERSION = pkg.version;
export const PROJECT_REPOSITORY_SLUG = new URL(PROJECT_REPOSITORY_URL).pathname.slice(1);
export const PROJECT_RELEASES_URL = `${PROJECT_REPOSITORY_URL}/releases`;
export const PLUGIN_DEVELOPMENT_DOCS_URL = `${PROJECT_REPOSITORY_URL}/blob/main/docs/en/plugins/index.md`;
