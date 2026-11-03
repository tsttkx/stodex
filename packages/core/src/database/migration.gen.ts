import type { DatabaseMigration } from "./migration"
import migration0 from "./migration/20260127222353_familiar_lady_ursula"
import migration1 from "./migration/20260211171708_add_project_commands"
import migration2 from "./migration/20260213144116_wakeful_the_professor"
import migration3 from "./migration/20260225215848_workspace"
import migration4 from "./migration/20260227213759_add_session_workspace_id"
import migration5 from "./migration/20260228203230_blue_harpoon"
import migration6 from "./migration/20260303231226_add_workspace_fields"
import migration7 from "./migration/20260309230000_move_org_to_state"
import migration8 from "./migration/20260312043431_session_message_cursor"
import migration9 from "./migration/20260323234822_events"
import migration10 from "./migration/20260410174513_workspace-name"
import migration11 from "./migration/20260413175956_chief_energizer"
import migration12 from "./migration/20260423070820_add_icon_url_override"
import migration13 from "./migration/20260427172553_slow_nightmare"
import migration14 from "./migration/20260428004200_add_session_path"
import migration15 from "./migration/20260501142318_next_venus"
import migration16 from "./migration/20260504145000_add_sync_owner"
import migration17 from "./migration/20260507164347_add_workspace_time"
import migration18 from "./migration/20260510033149_session_usage"
import migration19 from "./migration/20260511000411_data_migration_state"
import migration20 from "./migration/20260511173437_session-metadata"
import migration21 from "./migration/20260601010001_normalize_storage_paths"
import migration22 from "./migration/20260601202201_amazing_prowler"
import migration23 from "./migration/20260602002951_lowly_union_jack"
import migration24 from "./migration/20260602182828_add_project_directories"
import migration25 from "./migration/20260603001617_session_message_projection_indexes"
import migration26 from "./migration/20260603040000_session_message_projection_order"
import migration27 from "./migration/20260603141458_session_input_inbox"
import migration28 from "./migration/20260603160727_jittery_ezekiel_stane"
import migration29 from "./migration/20260604172448_event_sourced_session_input"
import migration30 from "./migration/20260605003541_add_session_context_snapshot"
import migration31 from "./migration/20260605042240_add_context_epoch_agent"
import migration32 from "./migration/20260611035744_credential"
import migration33 from "./migration/20260611192811_lush_chimera"
import migration34 from "./migration/20260612174303_project_dir_strategy"
import migration35 from "./migration/20260622142730_simplify_session_context_epoch"
import migration36 from "./migration/20260622170816_reset_v2_session_state"
import migration37 from "./migration/20260622202450_simplify_session_input"
import migration38 from "./migration/20260914143540_session-agent-task"
import migration39 from "./migration/20260916071623_cross-session-inbox"
import migration40 from "./migration/20260922123215_session_task_isolation_directory"
import migration41 from "./migration/20261004152722_share-origin"
import migration42 from "./migration/20261004164944_share-delete"

// Keep the registry synchronous so importing Database does not make every
// Session and server module part of an async shared chunk in native bundles.
export const migrations = [
  migration0,
  migration1,
  migration2,
  migration3,
  migration4,
  migration5,
  migration6,
  migration7,
  migration8,
  migration9,
  migration10,
  migration11,
  migration12,
  migration13,
  migration14,
  migration15,
  migration16,
  migration17,
  migration18,
  migration19,
  migration20,
  migration21,
  migration22,
  migration23,
  migration24,
  migration25,
  migration26,
  migration27,
  migration28,
  migration29,
  migration30,
  migration31,
  migration32,
  migration33,
  migration34,
  migration35,
  migration36,
  migration37,
  migration38,
  migration39,
  migration40,
  migration41,
  migration42,
] satisfies DatabaseMigration.Migration[]
