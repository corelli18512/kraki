import { currentLanguage, type LanguageCode } from '../i18n';

export const PRIVACY_POLICY_URL = 'https://app.kraki.chat/privacy/';
export const TERMS_OF_SERVICE_URL = 'https://kraki.chat/terms/';

/** Both pages hold the English text, then the Chinese one at `#zh`: open the
 *  section in the language the app is shown in (QA p12 F10). */
export function legalPageUrl(page: string, language: LanguageCode = currentLanguage()): string {
  return language === 'zh-Hans' ? `${page}#zh` : page;
}
