export const CREDENTIAL_TYPES = [
  "bearer",
  "basic",
  "api-key-header",
  "api-key-query",
] as const;

export type CredentialType = (typeof CREDENTIAL_TYPES)[number];

export interface BearerCredential {
  type: "bearer";
  token: string;
}

export interface BasicCredential {
  type: "basic";
  username: string;
  password: string;
}

export interface ApiKeyHeaderCredential {
  type: "api-key-header";
  name: string;
  value: string;
}

export interface ApiKeyQueryCredential {
  type: "api-key-query";
  name: string;
  value: string;
}

export type Credential =
  | BearerCredential
  | BasicCredential
  | ApiKeyHeaderCredential
  | ApiKeyQueryCredential;

export interface SystemRecord {
  id: string;
  origin: string;
  enabled: boolean;
  allowedHeaders: string[];
  credentialType: CredentialType | null;
  injectionName: string | null;
  updatedAt: string;
}

export interface RuntimeSystem extends SystemRecord {
  credential: Credential | null;
}

export interface SystemInput {
  id: string;
  origin: string;
  enabled: boolean;
  allowedHeaders: string[];
}

export interface SystemUpdate {
  origin?: string;
  allowedHeaders?: string[];
}
