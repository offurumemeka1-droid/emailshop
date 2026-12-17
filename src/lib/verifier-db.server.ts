import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import type { VerifyResult } from "./emails";
import { supabaseAdmin } from "@/integrations/supabase/client.server";

export type VerifierJobStatus = "queued" | "running" | "stopped" | "finished" | "failed";

export type VerifierJobRow = {
  id: string;
  owner_key: string;
  status: VerifierJobStatus;
  emails: string[];
  total_emails: number;
  next_index: number;
  valid_count: number;
  risky_count: number;
  invalid_count: number;
  unknown_count: number;
  results: VerifyResult[];
  error_message: string | null;
  created_at: string;
  updated_at: string;
};

type VerifierJobInsert = Omit<VerifierJobRow, "id" | "created_at" | "updated_at"> & {
  id?: string;
  created_at?: string;
  updated_at?: string;
};

type VerifierDatabase = Omit<Database, "public"> & {
  public: Omit<Database["public"], "Tables"> & {
    Tables: Database["public"]["Tables"] & {
      verifier_jobs: {
        Row: VerifierJobRow;
        Insert: VerifierJobInsert;
        Update: Partial<VerifierJobInsert>;
        Relationships: [];
      };
    };
  };
};

// This table is created by the verifier migration but is not in the generated
// Supabase schema snapshot. Keep its explicit row types isolated here.
export const verifierSupabaseAdmin =
  supabaseAdmin as unknown as SupabaseClient<VerifierDatabase>;
