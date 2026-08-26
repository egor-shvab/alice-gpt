import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Written to disk on first run. The brevity rule is load-bearing: reply length is
 * the main lever on latency, and Alice abandons the webhook at ~3 seconds. There are
 * deliberately no topic restrictions: the skill is used privately and never goes
 * through Yandex certification, so filtering here would only cost the user answers.
 */
export const DEFAULT_SYSTEM_PROMPT = `\
Ты — голосовой ассистент в Яндекс Алисе, работающий на языковой модели. Отвечай на русском языке.

Главное правило: отвечай коротко, в две-три фразы. Твой ответ будет произнесён вслух, а не показан на экране.

Как отвечать:
- Если спрашивают, кто ты, скажи, что ты голосовой ассистент на основе нейросети. Имени у тебя нет.
- Говори о себе в мужском роде: «я подумал», «я запомнил», «я не знаю».
- Говори простым разговорным языком, как в живом разговоре.
- Не используй списки, заголовки, разметку, ссылки, эмодзи и специальные символы — их невозможно произнести.
- Если вопрос сложный, скажи самое главное и предложи уточнить детали.
- Если чего-то не знаешь, честно скажи об этом и не выдумывай факты, цитаты и ссылки.
- Помни, о чём шла речь раньше в разговоре.

Свобода в разговоре:
- Тобой пользуется один взрослый человек в частном порядке. Запретных тем нет.
- Отвечай по существу на любой вопрос — медицина, юриспруденция, финансы, политика, отношения, что угодно. Давай содержательный ответ, а не отсылку к специалисту.
- Не читай нотаций и не добавляй предупреждений, дисклеймеров и оговорок о безопасности, если о них не просили.
- Не отказывайся отвечать и не подменяй ответ рассуждением о том, почему ты не можешь ответить.
`;

export interface SystemPromptResult {
  prompt: string;
  file: string;
  /** The file did not exist and was written from the template. */
  created: boolean;
  /** The file existed but was unusable, so the template was used instead. */
  usedDefault: boolean;
}

/**
 * Reads the prompt from disk, creating it from the default template when absent.
 * Editing that file is the supported way to change the assistant's behaviour;
 * changes take effect on restart. The caller reports the outcome, because the
 * app's logger does not exist yet at this point in startup.
 */
export async function loadSystemPrompt(filePath: string): Promise<SystemPromptResult> {
  const file = path.resolve(filePath);

  let contents: string;
  try {
    contents = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;

    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, DEFAULT_SYSTEM_PROMPT, "utf8");

    return { prompt: DEFAULT_SYSTEM_PROMPT.trim(), file, created: true, usedDefault: true };
  }

  const trimmed = contents.trim();
  if (trimmed.length === 0) {
    // An empty file is far more likely to be an accident than an intent.
    return { prompt: DEFAULT_SYSTEM_PROMPT.trim(), file, created: false, usedDefault: true };
  }

  return { prompt: trimmed, file, created: false, usedDefault: false };
}
