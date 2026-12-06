import { createDiscoveryClient, createTopicActions } from './clients';
import type { DiscoveryClient, TopicActions } from './clients';
import type {
  KbAreaMaterial,
  KbFinding,
  KbFunnelRun,
} from '../../api/kb/types.gen';
import { createAreasClient } from '../api/areas';
import type { AreasClient } from '../api/areas';
import { createExploreClient } from '../api/explore';
import type { ExploreClient } from '../api/explore';
import { createMaintenanceClient } from '../api/maintenance';
import type { MaintenanceClient } from '../api/maintenance';
import { createRepeatsClient } from '../api/repeats';
import type { RepeatsClient } from '../api/repeats';
import { createScienceClient } from '../api/science';
import type { ScienceClient } from '../api/science';
import type { KbClient } from '../api/client';
import type { DocTarget } from '../state/document';
import type { SettingsSection } from '../state/ui';
import type { IconName } from '../ui';

export interface ExploreClients {
  areas: AreasClient;
  explore: ExploreClient;
  science: ScienceClient;
  repeats: RepeatsClient;
  maintenance: MaintenanceClient;
  topics?: TopicActions;
  discovery?: DiscoveryClient;
}

export function createExploreClients(client: Pick<KbClient, 'call'>): ExploreClients {
  return {
    topics: createTopicActions(client),
    discovery: createDiscoveryClient(client),
    areas: createAreasClient(client),
    explore: createExploreClient(client),
    science: createScienceClient(client),
    repeats: createRepeatsClient(client),
    maintenance: createMaintenanceClient(client),
  };
}

export interface ExploreSectionProps {
  hidden?: boolean;
  clients?: ExploreClients;
  onOpenDocument?: (target: DocTarget) => void;
  onOpenSettings?: (section?: SettingsSection) => void;
}

export const STAGE_STEP: Record<KbFunnelRun['stage'], number> = {
  plan: 1,
  collect: 1,
  rules: 2,
  links: 2,
  decision: 3,
  repeats: 3,
  novelty: 4,
  ready: 5,
};

export const FINDING_LABEL_TEXT: Record<KbFinding['label'], string> = {
  contradicts: 'Contradicts your wiki',
  new: 'New',
  extends: 'Extends',
  branch: 'Branch',
  covered: 'Already in your wiki',
};

export const READ_MARK_LABEL: Record<NonNullable<KbAreaMaterial['read_mark']>, string> = {
  useful_method: 'Useful method',
  changed_my_view: 'Changed my view',
  already_knew: 'Already knew this',
  not_for_me: 'Not for me',
};

export const MATERIAL_KIND_ICON: Record<KbAreaMaterial['kind'], IconName> = {
  audio: 'audio',
  recording: 'mic',
  video: 'video',
  pdf: 'pdf',
  book: 'materials',
  docx: 'pdf',
  image: 'image',
  video_link: 'link',
  web: 'link',
  text: 'text',
};

/** "Mon", "Tue"… for a timestamp in the viewer's time zone; null when there is no usable date. */
export function weekdayShort(iso: string | null | undefined): string | null {
  if (!iso) { return null; }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) { return null; }
  return date.toLocaleDateString('en-US', { weekday: 'short' });
}
