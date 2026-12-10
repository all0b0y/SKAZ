/** Select the skill carried by an authenticated SKAZ grant. */
export function skazSkillSelection(humanizerEnabled) {
  return humanizerEnabled === true ? ['humanizer'] : [];
}
