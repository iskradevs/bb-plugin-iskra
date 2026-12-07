// Версия плагина 0.1.1 сохраняла в bb значение "medium" для режима Auto.
const autoLevel = 'medium';
export const levels = [
  { id: autoLevel, label: 'Auto', description: 'Настройка API Искры по умолчанию (сейчас Normal).' },
  { id: 'simple', label: 'Simple', description: 'Простой уровень сложности.' },
  { id: 'normal', label: 'Normal', description: 'Обычный уровень сложности.' },
  { id: 'hard', label: 'Hard', description: 'Максимальный уровень сложности.' },
];

export const model = {
  id: 'iskra', displayName: 'Искра', description: 'Агент Искры',
  supportedReasoningEfforts: levels.map(({ id, label, description }) => ({ reasoningEffort: id, label, description })),
  defaultReasoningEffort: autoLevel, isDefault: true,
};

export function executionFields(level = autoLevel) {
  if (level === autoLevel) return {};
  if (!levels.some(option => option.id === level)) throw new Error('Неизвестный уровень сложности Искры.');
  return { iskra_exec: { complexity: level } };
}
