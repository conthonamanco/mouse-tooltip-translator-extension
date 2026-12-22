import BaseTranslator from "./baseTranslator";
import * as util from "/src/util";
import { isSameLanguage } from "/src/util/lang.js";

// Chrome's built-in on-device translator (Chrome 138+). A language pack can
// only be downloaded from a page while the user interacts with it: in the
// background service worker Translator.create() just hangs. So the settings page
// calls prepare() to download, and translating only ever uses packs that are
// already there. Anything else throws and the fallback engine answers.
export default class browserAPI extends BaseTranslator {
  static detector = null;
  static translators = {};

  static async requestTranslate(text, sourceLang, targetLang) {
    if (typeof Translator === "undefined") {
      throw new Error("Chrome Translator API not available. Requires Chrome 138+");
    }
    const detectedLang =
      sourceLang === "auto" ? await this.detectLang(text) : sourceLang;
    if (!detectedLang) {
      throw new Error("Language detection failed or confidence too low.");
    }
    // nothing to translate (pt vs pt-BR included - there is no variant pair);
    // the caller may still translate it into the reverse language
    if (isSameLanguage(detectedLang, targetLang) || detectedLang === targetLang) {
      return { targetText: text, detectedLang };
    }
    const translator = await this.getTranslator(detectedLang, targetLang);
    return { targetText: await translator.translate(text), detectedLang };
  }

  static async wrapResponse(res, text, sourceLang, targetLang) {
    return {
      targetText: res.targetText,
      detectedLang: res.detectedLang,
      transliteration: "",
    };
  }

  static async getTranslator(sourceLanguage, targetLanguage) {
    const key = `${sourceLanguage}-${targetLanguage}`;
    if (!this.translators[key]) {
      const pair = { sourceLanguage, targetLanguage };
      const availability = await Translator.availability(pair);
      if (availability !== "available") {
        throw new Error(`Translator for ${key} is ${availability}`);
      }
      this.translators[key] = await Translator.create(pair);
    }
    return this.translators[key];
  }

  static async detectLang(text) {
    if (
      typeof LanguageDetector !== "undefined" &&
      (await LanguageDetector.availability()) === "available"
    ) {
      this.detector ??= await LanguageDetector.create();
      const [best] = await this.detector.detect(text);
      return best?.confidence > 0.5 ? best.detectedLanguage : null;
    }
    return await util.detectLangBrowser(text); // needs no download
  }

  // download the language pack; call from a page right after a user action
  static async prepare(sourceLang, targetLang) {
    if (typeof Translator === "undefined") return;
    // the page language is unknown with "auto", English is the best guess
    const sourceLanguage = sourceLang === "auto" ? "en" : sourceLang;
    if (isSameLanguage(sourceLanguage, targetLang)) return;
    try {
      const translator = await Translator.create({
        sourceLanguage,
        targetLanguage: targetLang,
      });
      translator.destroy();
    } catch (error) {
      console.log(error);
    }
  }
}
