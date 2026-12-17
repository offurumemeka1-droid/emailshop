import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { supabaseAdmin } from "@/integrations/supabase/client.server";

export type SenderOutcome = {
  email: string;
  ok: boolean;
  error?: string;
};

export type SenderJobStatus = "queued" | "running" | "stopped" | "finished" | "failed";

type SenderJobRow = {
  id: string;
  owner_key: string;
  status: SenderJobStatus;
  smtp_host: string;
  smtp_port: number;
  smtp_security: "ssl" | "starttls" | "none";
  auth_method: "plain" | "login";
  smtp_username: string;
  smtp_password: string | null;
  from_name: string;
  from_email: string;
  reply_to: string;
  subject: string;
  html: string;
  text: string;
  email_url: string;
  pause_ms: number;
  batch_cooldown_seconds: number;
  recipients: string[];
  total_recipients: number;
  next_index: number;
  sent_count: number;
  failed_count: number;
  error_message: string | null;
  outcomes: SenderOutcome[];
  created_at: string;
  updated_at: string;
};

type SenderJobInsert = Omit<SenderJobRow, "id" | "created_at" | "updated_at"> & {
  id?: string;
  created_at?: string;
  updated_at?: string;
};

type SenderDatabase = Omit<Database, "public"> & {
  public: Omit<Database["public"], "Tables"> & {
    Tables: Database["public"]["Tables"] & {
      sender_jobs: {
        Row: SenderJobRow;
        Insert: SenderJobInsert;
        Update: Partial<SenderJobInsert>;
        Relationships: [];
      };
    };
  };
};

// sender_jobs is provisioned in the connected Supabase project, but is not yet
// included in the generated Database type. Keep this table-specific typing
// separate rather than editing Lovable's generated types file.
export const senderSupabaseAdmin =
  supabaseAdmin as unknown as SupabaseClient<SenderDatabase>;
