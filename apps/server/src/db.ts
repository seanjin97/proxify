export const HTTP_METHODS = [
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
] as const;

export type HttpMethod = (typeof HTTP_METHODS)[number];

export type Realm = {
  id: string;
  name: string;
  domain: string;
  apikey?: string | undefined;
  allow: Partial<Record<HttpMethod, string[]>>;
};

export const db = new Map<string, Realm>();
