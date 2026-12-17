export type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[];

export type Database = {
  // Allows to automatically instantiate createClient with right options
  // instead of createClient<Database, { PostgrestVersion: 'XX' }>(URL, KEY)
  __InternalSupabase: {
    PostgrestVersion: "17.1";
  };
  public: {
    Tables: {
      extraction_emails: {
        Row: {
          country: string;
          created_at: string;
          email: string;
          id: number;
          job_id: string;
          reason: string;
          source_url: string;
          status: string;
        };
        ComputedFields: never;
        Insert: {
          country: string;
          created_at?: string;
          email: string;
          id?: never;
          job_id: string;
          reason?: string;
          source_url: string;
          status?: string;
        };
        Update: {
          country?: string;
          created_at?: string;
          email?: string;
          id?: never;
          job_id?: string;
          reason?: string;
          source_url?: string;
          status?: string;
        };
        Relationships: [
          {
            foreignKeyName: "extraction_emails_job_id_fkey";
            columns: ["job_id"];
            isOneToOne: false;
            referencedRelation: "extraction_jobs";
            referencedColumns: ["id"];
          },
        ];
      };
      extraction_jobs: {
        Row: {
          auto_verify: boolean;
          countries: string[];
          countries_done: number;
          created_at: string;
          dismissed: boolean;
          finished_at: string | null;
          id: string;
          keyword: string;
          note: string | null;
          owner_key: string;
          place_label: string;
          sites_per_country: number;
          skipped: number;
          status: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          auto_verify?: boolean;
          countries: string[];
          countries_done?: number;
          created_at?: string;
          dismissed?: boolean;
          finished_at?: string | null;
          id?: string;
          keyword: string;
          note?: string | null;
          owner_key: string;
          place_label: string;
          sites_per_country?: number;
          skipped?: number;
          status?: string;
          updated_at?: string;
        };
        Update: {
          auto_verify?: boolean;
          countries?: string[];
          countries_done?: number;
          created_at?: string;
          dismissed?: boolean;
          finished_at?: string | null;
          id?: string;
          keyword?: string;
          note?: string | null;
          owner_key?: string;
          place_label?: string;
          sites_per_country?: number;
          skipped?: number;
          status?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      extraction_pages: {
        Row: {
          claimed_at: string | null;
          country: string;
          depth: number;
          host: string;
          id: number;
          job_id: string;
          status: string;
          url: string;
        };
        ComputedFields: never;
        Insert: {
          claimed_at?: string | null;
          country: string;
          depth?: number;
          host: string;
          id?: never;
          job_id: string;
          status?: string;
          url: string;
        };
        Update: {
          claimed_at?: string | null;
          country?: string;
          depth?: number;
          host?: string;
          id?: never;
          job_id?: string;
          status?: string;
          url?: string;
        };
        Relationships: [
          {
            foreignKeyName: "extraction_pages_job_id_fkey";
            columns: ["job_id"];
            isOneToOne: false;
            referencedRelation: "extraction_jobs";
            referencedColumns: ["id"];
          },
        ];
      };
      extraction_worker: {
        Row: {
          id: number;
          schedule_id: number | null;
        };
        ComputedFields: never;
        Insert: {
          id?: number;
          schedule_id?: number | null;
        };
        Update: {
          id?: number;
          schedule_id?: number | null;
        };
        Relationships: [];
      };
    };
    Views: {
      [_ in never]: never;
    };
    Functions: {
      claim_extraction_pages: {
        Args: { p_limit: number };
        Returns: {
          claimed_at: string | null;
          country: string;
          depth: number;
          host: string;
          id: number;
          job_id: string;
          status: string;
          url: string;
        }[];
        SetofOptions: {
          from: "*";
          to: "extraction_pages";
          isOneToOne: false;
          isSetofReturn: true;
        };
      };
      claim_extraction_search: {
        Args: Record<PropertyKey, never>;
        Returns: {
          country: string;
          job_id: string;
          keyword: string;
          per_country: number;
        }[];
      };
      extraction_job_summaries: {
        Args: { p_owner: string };
        Returns: {
          auto_verify: boolean;
          countries_done: number;
          countries_total: number;
          created_at: string;
          emails_found: number;
          id: string;
          invalid_count: number;
          keyword: string;
          note: string;
          pages_left: number;
          place_label: string;
          risky_count: number;
          sites_found: number;
          skipped: number;
          status: string;
          valid_count: number;
        }[];
      };
      finish_extraction_jobs: {
        Args: Record<PropertyKey, never>;
        Returns: number;
      };
      record_extraction_page: {
        Args: {
          p_blocked: number;
          p_emails: string[];
          p_links: string[];
          p_ok: boolean;
          p_page_id: number;
          p_reasons: string[];
          p_statuses: string[];
        };
        Returns: undefined;
      };
      record_extraction_sites: {
        Args: {
          p_country: string;
          p_hosts: string[];
          p_job: string;
          p_note: string;
          p_urls: string[];
        };
        Returns: undefined;
      };
      set_extraction_worker: { Args: { p_active: boolean }; Returns: undefined };
    };
    Enums: {
      [_ in never]: never;
    };
    CompositeTypes: {
      [_ in never]: never;
    };
  };
};

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">;

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">];

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R;
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] & DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R;
      }
      ? R
      : never
    : never;

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    keyof DefaultSchema["Tables"] | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I;
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I;
      }
      ? I
      : never
    : never;

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    keyof DefaultSchema["Tables"] | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U;
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U;
      }
      ? U
      : never
    : never;

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    keyof DefaultSchema["Enums"] | { schema: keyof DatabaseWithoutInternals },
  EnumName extends (DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never) = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never;

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    keyof DefaultSchema["CompositeTypes"] | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends (PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never) = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never;

export const Constants = {
  public: {
    Enums: {},
  },
} as const;
