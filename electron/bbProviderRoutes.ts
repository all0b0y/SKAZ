export const BB_PICKER_ROUTES = [
  { method: 'GET', pattern: /^\/kb\/agents\/prefs$/u },
  { method: 'PUT', pattern: /^\/kb\/agents\/prefs\/default$/u },
  { method: 'PATCH', pattern: /^\/kb\/agents\/prefs\/models$/u },
] as const;
