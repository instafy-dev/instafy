"use strict";

/*
 * Browser step classifier, shared by the Desktop Personal Browser and the
 * hosted Shared Browser.
 *
 * classifyStep(op, target, ctx) -> { verdict, category, reason, code?, commit? }
 *   verdict  "allow" | "ask" | "refuse"
 *   category what the step is, used to title the approval dialog
 *   code     the refusal code for a "refuse" verdict
 *   commit   true on an ordinary "change" control whose label commits a
 *            change (Save, Speichern, Buchen), so a host that lets ordinary
 *            clicks run can still ask for it; never on menu items, tabs,
 *            tree items, disclosure or menu openers, navigation-area items,
 *            lists (a select, combobox or listbox) or their options
 *   consentRejection
 *            true on a cookie or consent banner's button that refuses
 *            consent ("Reject all", "Only necessary"): it shares nothing, so
 *            a host may take it without a prompt in every approval mode,
 *            while it still keeps its own guards (no link, no form). A
 *            refusal worded with an accept's verb ("Nichts akzeptieren",
 *            "Accept none", "Do not accept") is one only on a target the
 *            host found beside an accept of the same banner
 *            (`consentAcceptBeside: true`). A control or link in the same
 *            banner whose words accept is refused (`step_refused_consent`):
 *            Octo never accepts cookies, and the page under the banner is
 *            still there to use. An accept limited to the necessary cookies
 *            or to a selection saves a refusal, so it asks with `commit`
 *            instead
 *
 * A "choose" step picks one option of a list by its label. It is judged like
 * a click on a radio button named by the list's own label and that option:
 * signing in with another account is refused, their risk words ask in their
 * category, and nothing else asks more than an ordinary change. The list's
 * other options never count.
 *
 * A free ("allow") verdict only ever comes from structure: tag, role, link
 * shape, form method, page area. Label words and icon names only add risk.
 * The exceptions are short lists that also need the right structure: cookie
 * dismissals, page numbers, and the names and icons of controls that only
 * open or close part of the page ("Menü ein-/ausklappen", "Toggle
 * navigation", a hamburger icon) on a button outside a dialog.
 *
 * unnamedControlName(hints) names a control the page left unnamed from its
 * own hints (tooltip attribute, image text, icon name, the short text right
 * beside it, the first words of its row or card, position), so a prompt never
 * reads "button 5", and the alike controls of a list read apart ("+ beside
 * “Adult”"). Hosts mask it like any other control name.
 *
 * controlNameRulesInPage() runs inside the page (a host sends its source):
 * the text a control shows, without what never draws (scripts, styles, an
 * svg's metadata, title or defs, hidden parts), and for a list (a select or
 * a listbox) its chosen option, never all of them; and the short text right
 * beside an unnamed control and the first words of its row or card.
 * stepLabels names a list by its own label, or by that chosen option when it
 * has none. isPlaceholderName(text) is true for text that names nothing, such
 * as a bare media type ("image/svg+xml") a page or an svg's metadata leaves
 * where a name would be.
 *
 * isFreeSiteSearch(target, pageUrl, submittedEntries) is the stricter test a
 * host applies before it lets Enter in a site's own search box go without a
 * prompt under routine browsing: a GET of the page's own origin, in the same
 * tab, to a public address that is not risky once the form's entries are its
 * query, sending nothing key-like.
 *
 * Plain script: it uses the redaction module's credential words and nothing
 * else. Evaluated where `module` is undefined, it reads
 * `globalThis.__instafyBrowserRedaction` and sets
 * `globalThis.__instafyBrowserActionPolicy`, so a host can embed both files.
 */
(function defineBrowserActionPolicy(root, factory) {
  const redaction =
    typeof module === "object" && module && module.exports && typeof require === "function"
      ? require("./redaction")
      : root && root.__instafyBrowserRedaction;
  const api = factory(redaction);
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  } else if (root) {
    root.__instafyBrowserActionPolicy = api;
  }
})(typeof globalThis === "object" ? globalThis : null, function browserActionPolicyFactory(redaction) {
  if (!redaction || typeof redaction.CREDENTIAL_CONTEXT_SOURCE !== "string" || typeof redaction.CODE_WORD_SOURCE !== "string") {
    throw new Error("The browser action policy needs the redaction module.");
  }

  const START = "(?<![\\p{L}\\p{N}])";
  const END = "(?![\\p{L}\\p{N}])";
  const words = (list) => new RegExp(`${START}(?:${list.join("|")})${END}`, "iu");
  const anywhere = (list) => new RegExp(`(?:${list.join("|")})`, "iu");

  const credentialNoun = new RegExp(redaction.CREDENTIAL_CONTEXT_SOURCE, "iu");

  // The lists below are English and German. Buy, pay, order, send, delete,
  // cancel, confirm and save are there in French, Spanish, Italian,
  // Portuguese and Dutch too, the languages of the consent words below, in
  // the words buttons use ("Comprar", "Finalizar compra", "Pagar", "Enviar
  // mensagem", "Eliminar conta", "Je valide ma commande"), and match whole
  // words like the rest. An order or a purchase as a noun counts only with
  // its verb, so "Mes commandes" and "Ordina per prezzo" (sort by price)
  // stay ordinary, and so do "Huizen te koop" (for sale), German "wissen"
  // (know) and "stain remover": "koop", "wissen" and "remover" are left
  // out. A Dutch verb before a hyphen starts a shortened compound ("Betaal-
  // en verzendmethoden", "Verzend- en retourbeleid"), so it is no verb there.
  // Words that are also a headline's verb or an English word count only
  // first in a name (the FIRST_* lists below).
  const PURCHASE = words([
    "buy", "buy\\s+now", "purchase", "pay", "pay\\s+now", "payment", "checkout", "check\\s+out",
    "place\\s+order", "order\\s+now", "subscribe", "upgrade", "add\\s+to\\s+(?:cart|basket|bag)",
    "kaufen", "jetzt\\s+kaufen", "bezahlen", "zahlen", "zahlungspflichtig", "bestellen", "abonnieren",
    "zur\\s+kasse", "upgraden", "in\\s+den\\s+warenkorb",
    // French.
    "acheter", "achetez", "j['’]ach[èe]te", "payez", "paiement", "commandez", "je\\s+(?:commande|pa(?:ie|ye))",
    "(?:passer|valider|finaliser|confirmer|terminer)\\s+(?:(?:la|ma|votre|une)\\s+)?commande",
    "je\\s+(?:passe|valide|confirme|finalise|termine)\\s+(?:(?:la|le|ma|mon|votre)\\s+|l['’]\\s*)?" +
      "(?:commande|panier|achat|paiement)",
    "(?:valider|finaliser|confirmer)\\s+(?:l['’]\\s*|mon\\s+|votre\\s+)?achat",
    "valider\\s+(?:(?:le|mon|votre)\\s+)?panier", "ajouter\\s+au\\s+panier",
    // Spanish and Portuguese.
    "comprar", "c[óo]mpralo", "pagar", "pagamento", "encomendar", "pedir\\s+(?:ahora|ya)",
    "(?:finalizar|concluir|tramitar|realizar|hacer|fazer|confirmar|completar|efe(?:c)?tuar)\\s+" +
      "(?:(?:el|la|mi|tu|su|a|o|sua|seu|minha|meu)\\s+)?(?:compra|pedido|encomenda)",
    "fechar\\s+(?:(?:o|a)\\s+)?(?:pedido|compra|encomenda)",
    "(?:realizar|efectuar|confirmar|finalizar)\\s+(?:el\\s+)?pago", "(?:ir|proceder|continuar)\\s+al\\s+pago",
    "(?:a[ñn]adir|agregar)\\s+(?:al\\s+carrito|a\\s+la\\s+(?:cesta|bolsa))",
    "adicionar\\s+(?:ao\\s+(?:carrinho|cesto)|[àa]\\s+(?:cesta|sacola))",
    // Italian.
    "acquistare", "pagare", "procedi\\s+all['’]\\s*(?:acquisto|ordine)", "procedi\\s+con\\s+(?:l['’]\\s*)?ordine",
    "concludi\\s+(?:l['’]\\s*)?(?:acquisto|ordine)", "vai\\s+alla\\s+cassa", "aggiungi\\s+al\\s+carrello",
    // Dutch.
    "kopen", "koop\\s+nu", "betalen", "betaal(?!-)", "betaling", "bestel(?!-)", "afrekenen", "reken\\s+af",
    "naar\\s+de\\s+kassa",
    "bestelling\\s+(?:plaatsen|afronden|bevestigen)", "(?:plaats|bevestig)\\s+(?:(?:je|jouw|uw|de)\\s+)?bestelling",
    "(?:in|toevoegen\\s+aan|voeg\\s+toe\\s+aan)\\s+(?:(?:de|je|mijn)\\s+)?winkel(?:wagen|mand)(?:tje|je)?",
  ]);
  const TRANSFER = new RegExp(
    `${START}(?:transfer|transfers|withdraw|withdrawal|payout|send\\s+money|wire)${END}|überweis|auszahl`,
    "iu",
  );
  const CREDENTIAL_VERB = words([
    "create", "generate", "new", "add", "roll", "rotate", "regenerate", "revoke", "reset", "change", "renew",
    "erstellen", "generieren", "neu", "neue", "neuen", "neuer", "neues", "anlegen", "hinzufügen",
    "erneuern", "widerrufen", "zurücksetzen", "ändern", "sperren",
  ]);
  const PERMISSION = words([
    "invite", "share", "grant", "permission", "permissions", "access", "role", "roles",
    "add\\s+(?:member|members|user|users|people|collaborator|collaborators|seat|seats)",
    "make\\s+public", "authori[sz]e", "allow", "approve", "connect",
    "make\\s+(?:an?\\s+)?(?:admin|administrator|owner|member|moderator)", "(?:set|mark)\\s+as\\s+(?:admin|owner)",
    "promote", "demote", "transfer\\s+ownership", "change\\s+role",
    "einladen", "freigeben", "berechtigung", "berechtigungen", "rolle", "rollen", "zugriff",
    "teilen", "autorisieren", "erlauben", "genehmigen", "verbinden",
    "zum\\s+(?:admin|administrator|eigentümer|inhaber)\\s+machen", "als\\s+(?:admin|administrator)",
  ]);
  const DESTRUCTIVE = words([
    "delete", "remove", "erase", "destroy", "archive", "cancel", "deactivate", "disable", "leave",
    "unsubscribe", "discard", "clear", "sign\\s*out", "log\\s*out", "logout", "signout", "unlink",
    "disconnect", "close\\s+account", "close\\s+(?:workspace|organi[sz]ation|team|subscription)",
    "log\\s*off", "logoff", "terminate", "reset", "revoke", "wipe", "purge",
    "trash", "move\\s+to\\s+(?:trash|bin)", "bin", "block", "unblock", "ban", "kick",
    "report\\s+(?:spam|abuse|user|account|this|message|post|as)", "mark\\s+as\\s+spam",
    "löschen", "entfernen", "kündigen", "stornieren", "archivieren", "deaktivieren", "abmelden",
    "austragen", "verwerfen", "leeren", "trennen", "abbestellen", "beenden", "ausloggen", "auflösen",
    "widerrufen", "zurücksetzen", "(?:konto|account|abo|abonnement|mandant|firma|unternehmen)\\s+schließen",
    "papierkorb", "in\\s+den\\s+papierkorb", "blockieren", "sperren", "melden", "als\\s+spam\\s+markieren",
    // Delete and cancel in French, Spanish, Italian, Portuguese and Dutch.
    "supprimer", "effacer", "annuler", "r[ée]silier", "je\\s+(?:supprime|r[ée]silie)", "j['’](?:annule|efface)",
    "eliminar", "borrar", "suprimir", "apagar", "excluir", "cancelar", "anular", "dar(?:me|se)?\\s+de\\s+baja",
    "eliminare", "cancellare", "annullare", "disdici", "disdire",
    "verwijderen", "verwijder(?!-)", "annuleren", "annuleer", "opzeggen",
  ]);
  const DOWNLOAD = new RegExp(
    `${START}(?:backup|herunterladen|exportieren|datev|csv|tsv|xlsx?|pdf|ofx|qif|zip|mt940|camt)${END}|export|download`,
    "iu",
  );
  const MESSAGE = words([
    "send", "post", "publish", "reply", "comment", "tweet", "share\\s+post",
    "senden", "absenden", "versenden", "verschicken", "veröffentlichen", "antworten", "kommentieren", "posten",
    // Send in French, Spanish, Italian, Portuguese and Dutch.
    "envoyer", "envoyez", "j['’]envoie", "enviar", "inviare", "verzend(?!-)", "versturen", "verstuur",
  ]);
  // Commit words keep a labelled control out of the free menu, tab and
  // navigation rules. Bookkeeping verbs that change records belong here.
  const COMMIT = words([
    "save", "submit", "confirm", "create", "add", "new", "edit", "update", "apply", "book", "reserve",
    "sign", "accept", "agree", "continue", "next", "finish", "done", "ok", "yes", "enable", "activate",
    "assign", "import", "upload", "start", "run", "install", "generate", "rename", "move", "copy",
    "speichern", "bestätigen", "erstellen", "anlegen", "hinzufügen", "neu", "neue", "neuen", "neuer",
    "neues", "bearbeiten", "ändern", "aktualisieren", "übernehmen", "buchen", "festschreiben",
    "abschließen", "zuordnen", "akzeptieren", "zustimmen", "weiter", "fertig", "aktivieren",
    "importieren", "hochladen", "ja", "starten", "ausführen", "umbenennen", "verschieben", "kopieren",
    "mark", "markieren", "pay\\s+off", "settle", "verbuchen", "ausgleichen",
    "duplicate", "duplizieren", "clone", "klonen", "restore", "wiederherstellen",
    // Bookkeeping steps that rebook, reverse, file, issue, record, reconcile
    // or close a record. "Issue" and "file" count only with their object, so
    // a "File" menu or "Choose file" is not one.
    "(?:um|aus|ab|rück|zurück|gegen|storno)buchen", "übermitteln", "einreichen", "abgeben", "ausstellen",
    "erledigt", "abgleichen", "erfassen", "fakturieren", "verrechnen",
    "reconcile", "void", "write[\\s-]*off",
    "issue\\s+(?:an?\\s+)?(?:invoices?|refunds?|credit\\s+notes?)",
    "file\\s+(?:a\\s+|the\\s+)?(?:(?:tax\\s+)?returns?|reports?|tax(?:es)?)",
    // Confirm and save in French, Spanish, Italian, Portuguese and Dutch.
    "confirmer", "valider", "enregistrer", "sauvegarder", "je\\s+(?:confirme|valide|sauvegarde)", "j['’]enregistre",
    "confirmar", "guardar", "salvar",
    "confermare", "salvare",
    "bevestigen", "bevestig(?!-)", "opslaan",
  ]);
  // Words that are also a headline's verb ("Apple acquista una startup",
  // "Governo elimina portagens", "Quem paga a conta?") or an English word
  // ("Commander of the Order", "single-payer"). They count only where a
  // button puts its verb: first in one of the control's own names, after
  // marks, an icon font's name or a "yes", or right after an "and"
  // ("Elimina account", "Paga ora", "Sì, elimina", "Prenota e paga", "Payer
  // 49,90 €"), and never before a hyphen ("Commander-in-chief"). On a link to
  // another page the English ones count only as its whole name ("Commander").
  // Dutch "verzenden" is shipping too ("Verzenden en retourneren"), so it
  // counts last in a name, where Dutch puts the verb ("Bericht verzenden").
  // Italian "guarda" (look), French "envie" (wish) and "salve" (hello) are
  // left out.
  const FIRST_IN_NAME =
    "(?:^(?:[^\\p{L}\\p{N}]|[a-z]+(?:_[a-z]+)+(?![\\p{L}\\p{N}])|(?:yes|ok|oui|s[iìí]|sim|ja)(?![\\p{L}\\p{N}]))*" +
    "|(?<![\\p{L}\\p{N}])(?:e|ed|y|et)\\s+)";
  const first = (list) => new RegExp(`${FIRST_IN_NAME}(?:${list.join("|")})(?![\\p{L}\\p{N}-])`, "iu");
  const FIRST_PURCHASE = first([
    "compra", "compre", "paga", "pague", "acquista", "ordina\\s+(?:ora|adesso|subito)",
    "(?:conferma|completa|finalizza)\\s+(?:l['’]\\s*)?acquisto", "(?:effettua|conferma|completa|invia)\\s+(?:l['’]\\s*)?ordine",
  ]);
  const FIRST_PURCHASE_ENGLISH = first(["commander", "payer"]);
  const WHOLE_PURCHASE_ENGLISH = /^[^\p{L}\p{N}]*(?:commander|payer)[^\p{L}\p{N}]*$/iu;
  const FIRST_DESTRUCTIVE = first([
    "elimina", "elimine", "cancella", "annulla", "cancela", "cancele", "borra", "borre", "apague", "exclua",
  ]);
  const FIRST_MESSAGE = first(["invia", "env[íi]a", "envíe"]);
  const LAST_MESSAGE = new RegExp(`${START}verzenden[^\\p{L}\\p{N}]*$`, "iu");
  const FIRST_COMMIT = first(["salva", "conferma", "confirma", "confirme"]);
  // Bookkeeping nouns that name a step on a button ("Stornobuchung" posts a
  // reversal) but a list on a menu item, tab or navigation entry. They only
  // mark a button as a commit and leave the free navigation rules alone.
  const COMMIT_NOUN = words(["stornobuchung"]);
  const REVEAL = words([
    "reveal", "show", "view", "copy", "unhide", "display", "unmask",
    "anzeigen", "einblenden", "kopieren", "zeigen", "ansehen", "aufdecken",
  ]);
  // "eye" only as its own word or icon name (fa-eye, eye-off, EyeIcon), never
  // inside words such as "eyebrow" or "survey".
  const REVEAL_ICON =
    /(?<![\p{L}])eye(?:[-_]?(?:icon|open|off|slash|closed|fill|outline))?(?![\p{L}])|(?<![\p{L}])eye(?=icon|open|off|slash)|visibility|reveal|clipboard|(?<![\p{L}])copy/iu;
  const SIGN_IN_EXACT = /^(?:sign\s*in|log\s*in|login|sign\s*on|anmelden|einloggen|jetzt\s+anmelden|login\s+now)$/iu;
  // Identity providers. Sign-in phrasing only counts with one of these, so
  // "Mit Import fortfahren" or "Log in with your email below" stay ordinary.
  const IDENTITY_PROVIDERS =
    "(?:google|apple|microsoft|github|gitlab|bitbucket|facebook|linkedin|twitter|x|sso|saml|okta|slack|discord|amazon|azure|keycloak|passkeys?|single\\s+sign[\\s-]?on|security\\s+key|e-?mail|id\\s+austria|handy-?signatur)";
  const FEDERATED_SIGN_IN = new RegExp(
    [
      `(?:sign\\s*in|log\\s*in|login|sign\\s*up|register|continue|connect)\\s+(?:with|via|using)\\s+${IDENTITY_PROVIDERS}(?![\\p{L}\\p{N}])`,
      `(?:anmelden|einloggen|registrieren|fortfahren|weiter)\\s+mit\\s+(?:(?:ihrem|deinem|dem|der)\\s+)?${IDENTITY_PROVIDERS}(?![\\p{L}\\p{N}])`,
      `mit\\s+(?:(?:ihrem|deinem|dem|der)\\s+)?${IDENTITY_PROVIDERS}(?:[\\s-]?(?:konto|account|id))?\\s+(?:anmelden|einloggen|fortfahren|registrieren)`,
    ].join("|"),
    "iu",
  );
  const SEARCH_LABEL = words(["search", "suche", "suchen", "filter", "find", "finden", "durchsuchen"]);
  // A consent banner's button that refuses consent, in the languages the
  // other word lists cover and the main ones a banner uses, including a
  // refusal of the optional cookies ("Reject optional cookies", "Optionale
  // Cookies ablehnen") and of all of them ("Alle ablehnen", "Alles
  // ablehnen", "Ganz ablehnen"). Never an "allow" or "accept" phrase, even
  // "Allow necessary only": those words add risk wherever they appear; a
  // refusal worded with them is one only beside the notice's accept
  // (CONSENT_REFUSING_ACCEPT).
  const CONSENT_REJECT_EXACT = /^(?:reject(?:\s+all)?(?:\s+cookies)?|decline(?:\s+all)?(?:\s+cookies)?|refuse(?:\s+all)?|deny(?:\s+all)?|(?:reject|decline|refuse|deny)(?:\s+all)?\s+optional\s+cookies|only\s+(?:necessary|essential|required)(?:\s+cookies)?|(?:necessary|essential|required)(?:\s+cookies)?\s+only|use\s+(?:only\s+)?(?:necessary|essential)(?:\s+cookies)?(?:\s+only)?|continue\s+without\s+accepting|(?:alle|alles|ganz)\s+ablehnen|ablehnen|(?:alle\s+)?optionalen?\s+cookies\s+ablehnen|nur\s+(?:notwendige|erforderliche|essenzielle|technisch\s+notwendige)(?:\s+cookies)?|tout\s+refuser|refuser(?:\s+tout)?|refuser\s+(?:tous\s+)?(?:les\s+)?cookies\s+(?:optionnels|facultatifs)|continuer\s+sans\s+accepter|rechazar(?:\s+todo|\s+todas)?|rechazar\s+(?:todas\s+)?(?:las\s+)?cookies\s+opcionales|rifiuta(?:\s+tutto|\s+tutti)?|rifiuta(?:re)?\s+(?:tutti\s+)?(?:i\s+)?cookie\s+(?:opzionali|facoltativi)|rejeitar(?:\s+tudo|\s+todos|\s+todas)?|recusar(?:\s+tudo|\s+todos|\s+todas)?|(?:rejeitar|recusar)\s+(?:todos\s+)?(?:os\s+)?cookies\s+opcionais|apenas\s+(?:necess[aá]rios|essenciais)|alles\s+weigeren|weigeren|(?:alle\s+)?optionele\s+cookies\s+weigeren|weiger\s+(?:alle\s+)?optionele\s+cookies)$/iu;
  // Words that accept, agree or consent in a consent banner, in the same
  // languages: "Accept all", "I agree", "Alle akzeptieren", "Einwilligen",
  // "Tout accepter", "Consentir", "Accetta", "Acconsento", "aceitar e
  // continuar", "Akkoord", "Toestemming geven". Only these words: a banner's
  // "Disagree" toggles, its cookie policy link and its settings stay
  // ordinary steps.
  const CONSENT_ACCEPT_SOURCE = [
    "accept", "agree",
    "akzeptieren", "akzeptiere", "zustimmen", "stimme\\s+zu", "einverstanden", "annehmen",
    "einwilligen", "willige\\s+ein",
    "accepter", "accepte", "d['’]accord", "consentir", "consens",
    "aceptar", "acepto", "acepta", "de\\s+acuerdo", "consiento",
    "accetta", "accetto", "accettare", "acconsento", "acconsenti", "d['’]accordo",
    "aceitar", "aceito", "aceite", "aceita", "concordo", "de\\s+acordo", "consinto",
    "accepteren", "accepteer", "akkoord", "toestemming\\s+geven",
  ].join("|");
  const CONSENT_ACCEPT = new RegExp(`${START}(?:${CONSENT_ACCEPT_SOURCE})${END}`, "iu");
  // Words that allow. A privacy setting allows too ("Allow people to find
  // me"), so a name accepts with them only in a banner button's shape: the
  // verb with nothing but "all" and "cookies" beside it ("Allow", "Allow all
  // cookies", "Tout autoriser", "Autoriser tous les cookies", "Alle Cookies
  // zulassen", "Permitir todas", "Consenti tutti i cookie", "Alle cookies
  // toestaan").
  const CONSENT_ALLOW_SOURCE = "allow|zulassen|erlauben|autoriser|permitir|consenti|toestaan";
  const CONSENT_ALLOW = new RegExp(`${START}(?:${CONSENT_ALLOW_SOURCE})${END}`, "iu");
  const ALL_SOURCE = "all|every|everything|alle|alles|tout|tous|toutes|todo|todos|todas|tutto|tutti|tutte|tudo";
  const COOKIES_SOURCE = "(?:(?:the|les|las|los|os|as|i|gli|die|de)\\s+)?cookies?";
  const CONSENT_ALLOW_NAME = new RegExp(
    `^(?:(?:${ALL_SOURCE})\\s+)?(?:${COOKIES_SOURCE}\\s+)?(?:${CONSENT_ALLOW_SOURCE})(?:\\s+(?:${ALL_SOURCE}))?` +
      `(?:\\s+${COOKIES_SOURCE})?(?:\\s*(?:and|&|et|und|y|e|en)\\s+\\p{L}+)?$`,
    "iu",
  );
  // English "consent" is also the noun of "Manage consent" and "Consent
  // preferences", so it consents only as the verb a name starts with:
  // "Consent", "I consent", "Consent to all", "Consent and close". A section
  // of the settings named "Consent" opens like a menu, and only opens.
  const CONSENT_VERB_NAME = /^(?:yes[,!]?\s+)?(?:i\s+)?consent(?:\s+(?:to|and|&|all)(?![\p{L}\p{N}]).*)?$/iu;
  // An accept or allow word with a "not", "no" or "without" up to two words
  // before it refuses ("Do not accept", "No estoy de acuerdo", "Non sono
  // d'accordo", "Je n'accepte pas", "Continuer sans accepter →", "Keine
  // Cookies zulassen", "Geen toestemming geven").
  const CONSENT_NOT_ACCEPT = new RegExp(
    `${START}(?:(?:no|not|don['’]t|never|without|ne|pas|sans|não|nao|sem|nicht|kein(?:e|en)?|ohne|sin|senza|non|niet|geen|zonder(?:\\s+te)?)(?:\\s+[\\p{L}'’]+){0,2}\\s+|n['’])(?:${CONSENT_ACCEPT_SOURCE}|${CONSENT_ALLOW_SOURCE})${END}`,
    "giu",
  );
  // A refusal worded with an accept's or an allow's verb: the verb with a
  // word for nothing as its object ("Nichts akzeptieren", "Akzeptiere
  // nichts", "Accept none", "N'accepter aucun cookie"), or the verb negated
  // ("Nicht akzeptieren", "Do not accept", "Ne pas accepter", "No
  // aceptar"), with at most a "cookies" word beside it and no other word:
  // never an "all" word ("Alles akzeptieren und nichts verpassen", "Accept
  // all, nothing else"), a limit ("Accept none but necessary") or anyone
  // who accepts ("Je n'accepte pas"). Its words are an accept's, so it is a
  // banner's refusal only where the host found it beside an accept of the
  // same banner (`consentAcceptBeside`); anywhere else they are judged as
  // they always were.
  const CONSENT_NOTHING_SOURCE =
    "nichts|keine|nothing|none|rien|aucune?|nada|ning[uú]n[oa]?|niente|nessun[oa]?|nenhuma?|niets|geen";
  const CONSENT_NEGATION_SOURCE = "(?:do\\s+)?not|don['’]t|nicht|keinen?|ne(?:\\s+pas)?|no|não|nao|non|niet|geen";
  const CONSENT_VERB_SOURCE = `${CONSENT_ACCEPT_SOURCE}|${CONSENT_ALLOW_SOURCE}`;
  const CONSENT_REFUSING_ACCEPT = new RegExp(
    `^(?:(?:${CONSENT_NOTHING_SOURCE})(?:\\s+${COOKIES_SOURCE})?\\s+(?:${CONSENT_VERB_SOURCE})` +
      `|(?:n['’])?(?:${CONSENT_VERB_SOURCE})\\s+(?:${CONSENT_NOTHING_SOURCE})(?:\\s+${COOKIES_SOURCE})?` +
      `|(?:${CONSENT_NEGATION_SOURCE})(?:\\s+(?:${CONSENT_NOTHING_SOURCE}))?(?:\\s+${COOKIES_SOURCE})?\\s+(?:${CONSENT_VERB_SOURCE})` +
      `(?:\\s+(?:${CONSENT_NOTHING_SOURCE}))?(?:\\s+${COOKIES_SOURCE})?)$`,
    "iu",
  );
  // An accept limited to the necessary cookies or to a selection, or the
  // save of a banner's settings: "Accept only necessary", "Nur essenzielle
  // Cookies akzeptieren", "Accept selection", "Allow selection", "Save and
  // accept". That is how a refusal made in the banner's settings is saved, so
  // it is never refused, and it asks once in every mode: pre-ticked purposes
  // could ride along. With an "all" word it accepts all.
  const CONSENT_LIMITED = words([
    "necessary", "essential", "required", "technical",
    "notwendigen?", "notwendige", "erforderlichen?", "erforderliche", "essenziellen?", "essenzielle", "essentiellen?",
    "essentielle", "technisch",
    "n[ée]cessaires?", "essentiel(?:le)?s?", "techniques?",
    "necesari[ao]s?", "esencial(?:es)?", "t[ée]cnic[ao]s?",
    "necessari[aeio]?", "essenzial[ei]", "tecnic[ioe]", "tecniche",
    "necess[áa]ri[ao]s?", "essencia(?:l|is)",
    "noodzakelijke?", "essenti[ëe]le?", "functionele?",
    "selection", "selected", "choices?", "auswahl", "ausgew[äa]hlten?", "ausgew[äa]hlte",
    "s[ée]lection", "s[ée]lectionn[ée]e?s?", "choix", "selecci[óo]n", "seleccionad[ao]s?",
    "selezione", "selezionat[iea]", "sele[çc][ãa]o", "selecionad[ao]s?", "selectie", "geselecteerde?", "keuzes?",
    "save", "speichern", "enregistrer", "guardar", "salva(?:re)?", "salvar", "opslaan",
  ]);
  const CONSENT_ALL = new RegExp(`${START}(?:${ALL_SOURCE})${END}`, "iu");
  // A mark a banner puts after a name's words ("Consent →").
  const TRAILING_MARK = /[\s.!→›»>]/u;
  const DISMISS_EXACT = /^(?:reject\s+all|decline\s+all|only\s+necessary|necessary\s+only|use\s+necessary\s+only|essential\s+only|only\s+essential|close|dismiss|alle\s+ablehnen|nur\s+notwendige|nur\s+notwendige\s+cookies|nur\s+erforderliche|nur\s+essenzielle|schließen|×|✕)$/iu;
  const PAGE_LABEL = /^(?:\d{1,4}|next|next\s+page|previous|previous\s+page|prev|first|last|older|newer|weiter|zurück|vor|nächste|nächste\s+seite|vorherige|vorherige\s+seite|erste|letzte|seite\s+\d{1,4}|page\s+\d{1,4}|[‹›«»<>…]|\.\.\.)$/iu;
  // Whole names of controls that only open or close part of the page: a side
  // menu, a menu, a section. Bare verbs that could switch a setting
  // ("Toggle", "Umschalten", "Erweitern") are not on the list, and neither is
  // anything with a reveal word ("Mehr anzeigen", "Show more").
  const TOGGLE_OBJECT_EN =
    "(?:(?:main|side|navigation|nav|user|account|profile)\\s+)?(?:menu|navigation|nav|sidebar|side\\s*bar|side\\s*menu|drawer|panel|section|filters?|options|menu\\s+bar|toolbar)";
  const TOGGLE_OBJECT_DE =
    "(?:haupt|seiten|navigations|benutzer|profil|konto)?menü|(?:haupt|seiten)?navigation|seitenleiste|menüleiste|bereich|filter|optionen";
  const TOGGLE_VERB_DE =
    "ein-?\\s*/\\s*ausklappen|aus-?\\s*/\\s*einklappen|einklappen|ausklappen|aufklappen|zuklappen|öffnen|schließen|ein-?\\s*/\\s*ausblenden|ausblenden|umschalten|minimieren|maximieren";
  const TOGGLE_LABEL = new RegExp(
    `^(?:${[
      TOGGLE_OBJECT_EN,
      `(?:toggle|open|close|expand|collapse)(?:\\s+the)?\\s+${TOGGLE_OBJECT_EN}`,
      `${TOGGLE_OBJECT_EN}\\s+(?:toggle|toggler|button)`,
      "expand\\s*/\\s*collapse", "collapse\\s*/\\s*expand", "(?:expand|collapse)(?:\\s+all)?",
      "more(?:\\s+(?:options|actions))?", "actions", "hamburger(?:\\s+menu)?",
      `(?:${TOGGLE_OBJECT_DE})`,
      `(?:${TOGGLE_OBJECT_DE})\\s+(?:${TOGGLE_VERB_DE})`,
      "ein-?\\s*/\\s*ausklappen", "aus-?\\s*/\\s*einklappen", "einklappen", "ausklappen", "aufklappen", "zuklappen",
      "alle\\s+(?:ein|aus)klappen", "mehr", "weitere(?:\\s+(?:optionen|aktionen|funktionen))?", "aktionen",
      // Icon-font ligatures read as text.
      "menu_open", "more_(?:vert|horiz)", "expand_(?:more|less)", "unfold_(?:more|less)", "arrow_drop_(?:down|up)",
    ].join("|")})$`,
    "iu",
  );
  // Icon and class names of the same controls (fa-bars, pi-bars, a
  // hamburger, navbar-toggler, a sidebar toggle, a down caret, a kebab).
  // A bare chevron is left out: a wizard's next arrow is one.
  const TOGGLE_ICON =
    /(?<![\p{L}])(?:bars|hamburger|burger|menu|navbar-toggler|(?:side(?:bar|nav)|nav(?:bar)?|menu|drawer)[-_]?toggler?|toggle[-_](?:menu|nav|sidebar|drawer)|(?:chevron|caret|angle|arrow)[-_]?(?:down|up)|caret|collapsed?|expand(?:[-_](?:more|less))?|unfold(?:[-_]?(?:more|less))?|ellipsis(?:[-_][hv])?|dots(?:[-_](?:vertical|horizontal))?|kebab|more[-_](?:vert|horiz))(?![\p{L}])/iu;
  // Icon and class names that add risk the way label words do. Checked in
  // order, so "add-to-cart" is a purchase, not a commit.
  const RISKY_ICONS = [
    ["purchase", /(?<![\p{L}])(?:cart|shopping[-_]?cart|basket|credit[-_]?card|wallet|payment)(?![\p{L}])/iu],
    ["destructive", /(?<![\p{L}])(?:trash(?:[-_]?(?:can|alt|o))?|delete|remove|bin|garbage|archive|sign[-_]?out|log[-_]?out|logout|signout|power[-_]?off)(?![\p{L}])/iu],
    ["permission", /(?<![\p{L}])(?:share(?:[-_]?alt)?|user[-_]?(?:plus|add)|person[-_]?add|group[-_]?add)(?![\p{L}])/iu],
    ["download", /(?<![\p{L}])(?:download|cloud[-_]?download|file[-_]?(?:export|download|csv|pdf|excel|zip)|export)(?![\p{L}])/iu],
    ["message", /(?<![\p{L}])(?:paper[-_]?plane|send)(?![\p{L}])/iu],
    // "check" is left out: Bootstrap marks every checkbox "form-check".
    ["commit", /(?<![\p{L}])(?:save|floppy(?:[-_]?(?:o|disk))?|content[-_]?save|plus|add|upload|cloud[-_]?upload|edit|pencil|pen)(?![\p{L}])/iu],
  ];
  // Where an unnamed control sits in the visible page, by thirds across and
  // quarters down. Anything else a host passes is dropped.
  const POSITION_PHRASES = new Map([
    ["top left", "in the top left"], ["top right", "in the top right"],
    ["bottom left", "in the bottom left"], ["bottom right", "in the bottom right"],
    ["top", "at the top"], ["bottom", "at the bottom"],
    ["left", "on the left"], ["right", "on the right"], ["middle", "in the middle"],
  ]);
  // Generic nouns for an unnamed control's icon, never page text.
  const ICON_NOUNS = [
    ["profile", /(?<![\p{L}])(?:avatar|profile|profil|user|account|person|konto|benutzer)(?![\p{L}])/iu],
    ["menu", /(?<![\p{L}])(?:bars|hamburger|burger|menu|navbar-toggler)(?![\p{L}])|(?:side(?:bar|nav)|nav(?:bar)?|drawer)[-_]?toggler?/iu],
    ["notifications", /(?<![\p{L}])(?:bell|notifications?|benachrichtigungen?)(?![\p{L}])/iu],
    ["search", /(?<![\p{L}])(?:search|magnifier|magnifying[-_]?glass|lupe|suche)(?![\p{L}])/iu],
    ["settings", /(?<![\p{L}])(?:cog|cogs|gear|gears|settings|einstellungen)(?![\p{L}])/iu],
    ["help", /(?<![\p{L}])(?:help|question(?:[-_]?circle)?|hilfe)(?![\p{L}])/iu],
    ["close", /(?<![\p{L}])(?:close|times|xmark)(?![\p{L}])/iu],
    ["more", /(?<![\p{L}])(?:ellipsis(?:[-_][hv])?|dots|kebab|more[-_](?:vert|horiz))(?![\p{L}])/iu],
    ["delete", /(?<![\p{L}])(?:trash(?:[-_]?(?:can|alt|o))?|delete|remove|garbage)(?![\p{L}])/iu],
    ["download", /(?<![\p{L}])download(?![\p{L}])/iu],
    ["save", /(?<![\p{L}])(?:save|floppy(?:[-_]?(?:o|disk))?)(?![\p{L}])/iu],
    ["edit", /(?<![\p{L}])(?:edit|pencil|pen)(?![\p{L}])/iu],
    ["add", /(?<![\p{L}])(?:plus|add)(?![\p{L}])/iu],
    ["filter", /(?<![\p{L}])(?:filter|funnel)(?![\p{L}])/iu],
    ["calendar", /(?<![\p{L}])calendar(?![\p{L}])/iu],
    ["print", /(?<![\p{L}])print(?:er)?(?![\p{L}])/iu],
    ["mail", /(?<![\p{L}])(?:mail|envelope)(?![\p{L}])/iu],
    ["home", /(?<![\p{L}])(?:home|house)(?![\p{L}])/iu],
    ["expand", /(?<![\p{L}])(?:(?:chevron|caret|angle|arrow)[-_]?(?:down|up)|caret|expand(?:[-_](?:more|less))?)(?![\p{L}])/iu],
  ];
  const FILE_EXTENSION = /\.(?:csv|tsv|xls|xlsx|json|xml|txt|pdf|zip|gz|ofx|qif|mt940|sta|camt|053|xbrl)$/i;
  const FREE_KEYS = new Set(["Tab", "Escape", "PageUp", "PageDown", "Home", "End"]);
  const ARROW_KEYS = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]);
  const TEXT_INPUT_TYPES = new Set(["", "text", "search", "email", "url", "tel", "number", "password"]);
  const VALUE_WIDGET_ROLES = new Set([
    "slider", "spinbutton", "listbox", "option", "radio", "radiogroup", "combobox", "menuitemradio",
    "menuitemcheckbox", "checkbox", "switch",
  ]);
  const VALUE_INPUT_TYPES = new Set(["range", "number", "radio", "checkbox", "date", "time", "datetime-local", "month", "week", "color"]);
  const NAVIGATION_AREAS = ["nav", "menu", "menubar", "tree", "tablist"];
  // The words at the end of a name that only say where it opens: "in a new
  // tab" or "(opens in a new window)", in English and German. Their "new" and
  // "neuen" are no commit words (withoutNewTabWords). They read a name whose
  // spaces cleanText made single, with no run of repeated characters for a
  // match to retry from, and what they leave is trimmed one character at a
  // time (withoutSeparators).
  const OPENS_NEW_TAB = new RegExp(
    `(?<![\\p{L}\\p{N}])\\(?(?:${[
      "(?:opens?\\s)?in\\s(?:a\\s)?new\\s(?:tab|window)",
      "(?:öffnet\\s(?:sich\\s)?)?in\\s(?:einem\\s)?neuen\\s(?:tab|fenster)(?:\\söffnen)?",
      "(?:öffnet\\s(?:sich\\s)?)?in\\sneuem\\s(?:tab|fenster)(?:\\söffnen)?",
    ].join("|")})\\)?[.!]?$`,
    "iu",
  );
  const SEPARATORS = new Set([" ", ",", ":", ";", "\u2013", "\u2014", "-"]);

  // Risky addresses are judged by the address only.
  const RISKY_SIGN_OUT = /^(?:log-?out|sign-?out|sign_out|log_out|abmelden|unsubscribe|abbestellen|austragen|newsletter-abmelden)$/i;
  const ACTION_SEGMENTS = new Map([
    ["delete", "destructive"], ["remove", "destructive"], ["cancel", "destructive"], ["revoke", "credential"],
    ["unlink", "destructive"], ["löschen", "destructive"], ["loeschen", "destructive"],
    ["stornieren", "destructive"], ["kündigen", "destructive"], ["kuendigen", "destructive"],
    ["confirm", "permission"], ["approve", "permission"], ["accept", "permission"], ["join", "permission"],
    ["verify", "permission"], ["activate", "permission"], ["reset", "credential"], ["forward", "message"],
  ]);
  const TOKEN_LINK_SEGMENTS = new Map([
    ["invite", "permission"], ["invites", "permission"], ["invitation", "permission"],
    ["invitations", "permission"], ["einladung", "permission"], ["magic", "credential"],
    ["magic-link", "credential"], ["magiclink", "credential"], ["reset", "credential"],
    ["reset-password", "credential"], ["password-reset", "credential"], ["passwort-zuruecksetzen", "credential"],
  ]);
  const SEARCH_QUERY_KEYS = new Set(["q", "query", "search", "s", "suche", "term", "keyword", "keywords", "filter", "text"]);

  const CATEGORY_TITLES = Object.freeze({
    purchase: "Purchase or payment",
    transfer: "Money transfer",
    message: "Send a message",
    permission: "Sharing or access change",
    credential: "Key or password change",
    download: "Download or export",
    destructive: "Delete, cancel or sign out",
    may_show_secret: "May show a secret",
    change: "Change something",
  });

  const REFUSALS = Object.freeze({
    reveal_secret: {
      code: "step_refused_secret",
      message: "Revealing or copying a credential is never done by the agent. Stop and tell the user which control shows the value; they can open this page in their own browser.",
    },
    sign_in: {
      code: "step_refused_sign_in",
      message: "Signing in is the user's step. Use request_human_input on the sign-in fields or ask the user to sign in, then continue after they do.",
    },
    upload: {
      code: "step_refused_upload",
      message: "Choosing or uploading files is the user's step. Ask the user to choose the file themselves.",
    },
    // A press of a notice's accept: nothing was pressed, and the page under
    // the notice is still there to read and use. It never says the notice
    // covers the page (one that covers nothing was then called covered, on a
    // page made for the person) nor sends anyone to answer it: a turn asked
    // the person to accept, and paused on a notice whose only button was its
    // accept.
    consent: {
      code: "step_refused_consent",
      message: "Octo never accepts cookies, so nothing was pressed. Carry on under the notice from a fresh snapshot. If it covers what you need, open that link by its address, or another official source.",
    },
    sensitive: {
      code: "sensitive_input_blocked",
      message: "Agent typing into password, verification-code, or payment fields is blocked.",
    },
  });

  const lower = (value) => (typeof value === "string" ? value.trim().toLowerCase() : "");
  const cleanText = (value) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "");

  function allow(category, reason) {
    return { verdict: "allow", category, reason };
  }
  function ask(category, reason) {
    return { verdict: "ask", category, reason };
  }
  function refuse(category, reason) {
    return { verdict: "refuse", category, reason, code: REFUSALS[category].code };
  }

  function labelOf(target) {
    return cleanText([target.ariaLabel, target.text, target.title, target.value].filter(Boolean).join(" "));
  }

  // A control's own names, each on its own, for the words that count only
  // first or last in a name.
  function namesOf(...values) {
    return values.map(cleanText).filter(Boolean);
  }

  // The labels of a form's submit buttons, which a host joins with " | ".
  function submitNamesOf(target) {
    return namesOf(...cleanText(target.formSubmitLabels).split("|"));
  }

  // A bare media type ("image/svg+xml", "image/png"): what an svg's metadata,
  // an <object> or a CMS's alt text leaves where a name would be.
  // Software writes the type in lower case, so a person's label that joins
  // two words with a slash ("Audio/Video", "Model/Year") still names something.
  const MEDIA_TYPE_NAME = /^(?:image|video|audio|application|text|font|model|multipart)\/[A-Za-z0-9][A-Za-z0-9.+-]*(?:\s*;.*)?$/;

  /** Text that names nothing, so a host never shows it as a name or a title. */
  function isPlaceholderName(value) {
    const text = cleanText(value);
    return !text || MEDIA_TYPE_NAME.test(text);
  }

  // The text as a name: empty when it names nothing.
  const nameText = (value) => {
    const text = cleanText(value);
    return text && !MEDIA_TYPE_NAME.test(text) ? text : "";
  };

  /**
   * Visible text and accessible name, for dialogs that show both when they
   * differ. `shownText`, when the host reads it, is the text the control
   * draws; `text` is every text inside it. A list (a select, a combobox or a
   * listbox) has one name: its own label ("Start"), or, with none, the option
   * it shows. Its options are values, never its name.
   */
  function stepLabels(target) {
    const accessible = nameText(target.ariaLabel || "");
    if (isList(target)) {
      const name = accessible || nameText(target.shownText) || nameText(target.title);
      return { accessible: name, visible: name, differ: false };
    }
    const drawn = typeof target.shownText === "string" ? target.shownText : target.text;
    const visible = nameText(drawn) || nameText(target.value) || nameText(target.title);
    return { accessible, visible, differ: Boolean(accessible && visible && accessible !== visible) };
  }

  function areasOf(target) {
    return lower(target.areas).split(/\s+/).filter(Boolean);
  }

  // A control whose click submits its form: a submit button, or an element
  // whose click the page describer found reaches one (formSubmission
  // "button"), such as its label or something inside it, a field inside it
  // included ("nested").
  function isSubmitControl(target) {
    const tag = lower(target.tag);
    const type = lower(target.type);
    const owned = Boolean(cleanText(target.formOwnerIdentity));
    return owned && ((tag === "button" && (type === "submit" || type === "")) ||
      (tag === "input" && (type === "submit" || type === "image")) ||
      target.formSubmission === "button" || target.formSubmission === "nested");
  }

  // The risk of the address a form step sends to, judged like a link's. The
  // address is the submission's own: the submitter's formaction when it has
  // one. A dialog submission sends nothing.
  function submissionAddressRisk(target) {
    if (lower(target.formMethod) === "dialog") return null;
    const action = cleanText(target.formActionUrl);
    return action ? classifyAddress(action) : null;
  }

  // A plain GET of the page's own site in the same tab, as a site's search
  // box sends. The method, address and target are the submission's own, so a
  // default button that posts elsewhere, or opens another window, is not
  // one; neither is a submission whose address is unknown or risky.
  function isSameSiteGetSubmission(target, ctx) {
    const action = cleanText(target.formActionUrl);
    if (!action || target.formNewWindow === true || target.formSubmission === "nested" ||
      lower(target.formMethod || "get") !== "get") return false;
    const actionSite = siteOf(action);
    const pageSite = ctx && ctx.pageUrl ? siteOf(ctx.pageUrl) : null;
    return Boolean(actionSite) && actionSite === pageSite && !classifyAddress(action);
  }

  function isButtonLike(target) {
    const tag = lower(target.tag);
    const role = lower(target.role);
    const type = lower(target.type);
    return tag === "button" || role === "button" || (tag === "input" && ["button", "submit", "image", "reset"].includes(type));
  }

  function isEditable(target) {
    const tag = lower(target.tag);
    const role = lower(target.role);
    const type = lower(target.type);
    return target.contentEditable === true ||
      tag === "textarea" ||
      (tag === "input" && TEXT_INPUT_TYPES.has(type)) ||
      ["textbox", "searchbox", "combobox"].includes(role);
  }

  function isValueWidget(target) {
    const tag = lower(target.tag);
    const role = lower(target.role);
    const type = lower(target.type);
    return tag === "select" || VALUE_WIDGET_ROLES.has(role) || (tag === "input" && VALUE_INPUT_TYPES.has(type));
  }

  // A list a person picks an option from: a select, a combobox or a listbox.
  function isList(target) {
    const role = lower(target.role);
    return lower(target.tag) === "select" || role === "combobox" || role === "listbox";
  }

  function siteOf(value) {
    try {
      const parsed = new URL(value);
      return parsed.hostname.replace(/^www\./i, "").toLowerCase();
    } catch {
      return null;
    }
  }

  function isSearchField(target) {
    const tag = lower(target.tag);
    const role = lower(target.role);
    const type = lower(target.type);
    if (target.contentEditable === true || tag === "textarea") return false;
    if (lower(target.formMethod) === "post") return false;
    if (type === "search" || role === "searchbox") return true;
    if (areasOf(target).includes("search")) return tag === "input" || role === "combobox" || role === "textbox";
    if (!(tag === "input" && ["", "text"].includes(type)) && role !== "combobox") return false;
    return SEARCH_LABEL.test(cleanText([target.ariaLabel, target.placeholder, target.name, target.id, target.title].filter(Boolean).join(" ")));
  }

  // A short form with exactly one password field. Change-password and
  // sign-up forms with a confirmation field have more than one.
  function isSignInForm(target) {
    const passwords = target.formPasswordCount === undefined ? 1 : Number(target.formPasswordCount);
    return target.formHasPassword === true && passwords === 1 && Number(target.formFieldCount || 0) <= 4;
  }

  function isPlainHttpLink(target) {
    if (target.linkSelf !== true) return false;
    try {
      const protocol = new URL(cleanText(target.href)).protocol;
      return protocol === "http:" || protocol === "https:";
    } catch {
      return false;
    }
  }

  function credentialish(target, label) {
    return target.credentialContext === true || target.nearMaskedText === true || credentialNoun.test(label);
  }

  /**
   * The named category of a label, or null for a label with no risk words.
   * `names` are the label's names one by one, for the words that count only
   * first or last in a name; `link` is true for a link to another page.
   */
  function categoryOfLabel(label, names = [label], link = false) {
    if (!label) return null;
    const some = (pattern) => names.some((name) => pattern.test(name));
    if (PURCHASE.test(label) || some(FIRST_PURCHASE) ||
      some(link ? WHOLE_PURCHASE_ENGLISH : FIRST_PURCHASE_ENGLISH)) return "purchase";
    if (TRANSFER.test(label)) return "transfer";
    const destructive = DESTRUCTIVE.test(label) || some(FIRST_DESTRUCTIVE);
    if (credentialNoun.test(label)) return CREDENTIAL_VERB.test(label) || destructive ? "credential" : "may_show_secret";
    if (destructive) return "destructive";
    if (PERMISSION.test(label)) return "permission";
    if (DOWNLOAD.test(label)) return "download";
    if (isMessageLabel(label, names)) return "message";
    return null;
  }

  function isMessageLabel(label, names = [label]) {
    return MESSAGE.test(label) || names.some((name) => FIRST_MESSAGE.test(name) || LAST_MESSAGE.test(name));
  }

  function isCommitLabel(label, names = [label]) {
    return COMMIT.test(label) || names.some((name) => FIRST_COMMIT.test(name));
  }

  // The name without the marks after its words, one character at a time:
  // a pattern anchored at the end would retry from every mark.
  function withoutTrailingMarks(name) {
    let end = name.length;
    while (end > 0 && TRAILING_MARK.test(name[end - 1])) end -= 1;
    return name.slice(0, end);
  }

  // A control's names in a consent banner, each without the marks after its
  // words.
  function consentNames(target) {
    return [target.ariaLabel, target.text, target.title, target.value]
      .map((name) => withoutTrailingMarks(cleanText(name)))
      .filter(Boolean);
  }

  // Whether every name of a control the host found beside an accept of the
  // same banner (`consentAcceptBeside`) is a refusal in an accept's words
  // (CONSENT_REFUSING_ACCEPT).
  function refusesBesideAnAccept(target) {
    if (target.consentAcceptBeside !== true) return false;
    const names = consentNames(target);
    return names.length > 0 && names.every((name) => CONSENT_REFUSING_ACCEPT.test(name));
  }

  // What a control's words do in a consent banner: "accept" for an accept
  // word that no "not" or "without" turns into a refusal, "limited" for one
  // limited to the necessary cookies or to a selection, and null for none
  // and for a refusal's own words.
  function consentStep(target, label) {
    if (!label || CONSENT_REJECT_EXACT.test(label) || refusesBesideAnAccept(target)) return null;
    const names = consentNames(target);
    const opener = target.menuOpener === true || lower(target.tag) === "summary";
    const plain = label.replace(CONSENT_NOT_ACCEPT, " ");
    const limited = CONSENT_LIMITED.test(label) && !CONSENT_ALL.test(label);
    const accepts = CONSENT_ACCEPT.test(plain) ||
      names.some((name) => CONSENT_ALLOW_NAME.test(name)) ||
      (limited && CONSENT_ALLOW.test(plain)) ||
      (!opener && names.some((name) => CONSENT_VERB_NAME.test(name)));
    if (!accepts) return null;
    return limited ? "limited" : "accept";
  }

  function riskyLabel(label, names = [label]) {
    return categoryOfLabel(label, names) !== null || isCommitLabel(label, names);
  }

  /** The risk an icon or class name adds: a category, "commit", or null. */
  function categoryOfIcon(iconHint) {
    const hint = cleanText(iconHint);
    if (!hint) return null;
    for (const [category, pattern] of RISKY_ICONS) {
      if (pattern.test(hint)) return category;
    }
    return null;
  }

  // A button-like control that only opens or closes part of the page, by its
  // own names or, when it has none, by its icon. The caller has already ruled
  // out risk words, risky icons, reveal words, form submits and dialogs.
  function isToggleControl(target, label) {
    if (!isButtonLike(target) && lower(target.tag) !== "a") return false;
    const names = [target.ariaLabel, target.text, target.title].map(cleanText).filter(Boolean);
    if (names.some((name) => TOGGLE_LABEL.test(name))) return true;
    return !label && TOGGLE_ICON.test(cleanText(target.iconHint));
  }

  // The name without the words at its end that only say where it opens:
  // "Open Winter Market in a new tab" is "Open Winter Market", and "Programme
  // (opens in a new window)" is "Programme".
  function withoutNewTabWords(name) {
    const text = cleanText(name);
    return OPENS_NEW_TAB.test(text) ? withoutSeparators(text.replace(OPENS_NEW_TAB, "")) : text;
  }

  // The text without the spaces, commas, colons and dashes at its ends, one
  // character at a time.
  function withoutSeparators(text) {
    let start = 0;
    let end = text.length;
    while (start < end && SEPARATORS.has(text[start])) start += 1;
    while (end > start && SEPARATORS.has(text[end - 1])) end -= 1;
    return text.slice(start, end);
  }

  // Whether the control sits in a form, by any of the facts a host gives of
  // one: its form's owner, name or address, its submit labels or fields.
  function inForm(target) {
    return Boolean(cleanText(target.formOwnerIdentity) || cleanText(target.formActionText) ||
      cleanText(target.formActionUrl) || cleanText(target.formSubmitLabels) || target.formSubmits === true ||
      Number(target.formFieldCount || 0) > 0);
  }

  function controlKind(hints) {
    const tag = lower(hints.tag);
    const role = lower(hints.role);
    const type = lower(hints.type);
    if (role === "link" || (tag === "a" && !role)) return "link";
    if (["menuitem", "menuitemcheckbox", "menuitemradio"].includes(role)) return "menu item";
    if (role === "tab") return "tab";
    if (role === "checkbox" || role === "switch" || (tag === "input" && type === "checkbox")) return "checkbox";
    if (tag === "select" || role === "combobox" || role === "listbox") return "list";
    if (tag === "textarea" || role === "textbox" || role === "searchbox" ||
      (tag === "input" && TEXT_INPUT_TYPES.has(type))) return "field";
    if (isButtonLike(hints)) return "button";
    return "control";
  }

  /**
   * A short name for a control the page left unnamed, built from the page's
   * own hints: a tooltip attribute or described-by text, an image's alt text
   * or an svg title, a generic noun for its icon, and where it sits ("top
   * right"), or, in a row or a card, the first words of that row or card
   * ("button beside “Adult”"), so the alike controls of a list are told
   * apart. A control whose own name is only marks (`marks`: "+", "−", "×")
   * is named by them, told apart the same way ("+ beside “Adult”"). With
   * no row's words, the heading of the card it sits in (`card`) tells it
   * apart instead ("button in “Entree museum”"). Never field values. An
   * image text that is an address or an email address is replaced by the
   * icon noun, and words beside it or in its row that are one, hold a value
   * the redaction rules mask or are longer than 40 characters are not used,
   * nor a card's heading longer than 60.
   */
  function unnamedControlName(hints) {
    const source = hints && typeof hints === "object" ? hints : {};
    const short = (value, max = 80) => Array.from(nameText(value)).slice(0, max).join("");
    const kind = controlKind(source);
    const where = POSITION_PHRASES.get(lower(source.position)) || "";
    const placed = (base) => (where ? `${base} ${where}` : base);
    const tooltip = short(source.tooltip) || short(source.describedBy);
    if (tooltip) return tooltip;
    // Words of the page around it, quoted as where it sits, never as its own
    // name: the short text right beside it ("button next to “Idioma”"), and
    // the first words of its row or card. Whole or not at all: a key's first
    // 40 characters are no value the redaction rules know. Never words that
    // are an address, or that hold a value the redaction rules mask (a key, a
    // code): the page's text masks one by the words around it ("Deploy
    // key"), which a name quoting it does not carry.
    const words = (value, max = 40) => {
      const text = nameText(value);
      return text && Array.from(text).length <= max && /\p{L}/u.test(text) &&
        !/@|:\/\/|^www\./i.test(text) && !looksKeyLike(text) ? text : "";
    };
    const nearby = words(source.nearby);
    const row = words(source.row);
    const card = row ? "" : words(source.card, 60);
    const marks = short(source.marks, 8);
    if (marks && !/[\p{L}\p{N}]/u.test(marks)) {
      if (nearby) return `${marks} next to \u201c${nearby}\u201d`;
      if (row) return `${marks} beside \u201c${row}\u201d`;
      return card ? `${marks} in \u201c${card}\u201d` : marks;
    }
    const beside = (base) => (row
      ? `${base} beside \u201c${row}\u201d`
      : card ? `${base} in \u201c${card}\u201d` : placed(base));
    const image = short(source.image);
    if (image && !/@|:\/\/|^www\./i.test(image)) return beside(`${image} ${kind}`);
    const hint = cleanText(source.iconHint);
    const noun = hint ? (ICON_NOUNS.find(([, pattern]) => pattern.test(hint)) || [null])[0] : null;
    if (noun === "profile") return placed(`${source.hasImage === true ? "profile picture" : "account"} ${kind}`);
    if (noun) return beside(`${noun} ${kind}`);
    if (nearby) return placed(`${kind} next to \u201c${nearby}\u201d`);
    if (row) return `${kind} beside \u201c${row}\u201d`;
    return card ? `${kind} in \u201c${card}\u201d` : placed(`unnamed ${kind}`);
  }

  // Runs inside the page: it uses nothing from this file's scope, so a host
  // sends its source into the page (Shared) or into an isolated world
  // (Personal).
  function controlNameRulesInPage() {
    const SVG = "http://www.w3.org/2000/svg";
    const NEVER_DRAWN = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"]);
    // An svg draws text only in these (a foreignObject draws the HTML inside
    // it); its metadata, title, desc, defs, style, symbols, masks and
    // gradients draw none.
    const SVG_TEXT = new Set(["svg", "g", "a", "switch", "text", "tspan", "textPath", "foreignObject"]);
    // A control's own text is short; a link around a whole card is cut here
    // (its full text still reaches the step's risk words as textContent).
    const MAX_NODES = 400;
    const CONTROL = "a[href], button, input, select, textarea, [role='button'], [role='link']";
    const clean = (value, max) =>
      (typeof value === "string" ? value : "").replace(/\s+/g, " ").trim().slice(0, max);
    const isElement = (node) => Boolean(node) && node.nodeType === 1;
    // What the page's CSS says, not the `hidden` attribute alone: a page's
    // own style can show a part the attribute hides.
    const hidden = (element) => {
      try {
        return element.ownerDocument.defaultView.getComputedStyle(element).display === "none";
      } catch (_) {
        return element.hasAttribute("hidden");
      }
    };
    // What a list shows is the option it holds, never all of its options: a
    // closed select draws only its chosen option, and a listbox's chosen
    // options are the ones marked selected. Null for any other element.
    const chosenTextOf = (element, max) => {
      const role = String(element.getAttribute("role") || "").trim().toLowerCase().split(/\s+/)[0];
      let chosen = null;
      if (String(element.tagName).toUpperCase() === "SELECT") {
        chosen = Array.from(element.selectedOptions || [], (option) => option.label || option.text || "");
      } else if (role === "listbox") {
        chosen = Array.from(element.querySelectorAll("[role='option'][aria-selected='true']"))
          .slice(0, 8)
          .map((option) => shownTextOf(option, max));
      }
      return chosen === null ? null : clean(chosen.filter((text) => clean(text, max)).join(", "), max);
    };
    // The text `element` draws, in document order: what textContent holds,
    // less what never draws.
    const shownTextOf = (element, max = 2_000) => {
      const chosen = isElement(element) ? chosenTextOf(element, max) : null;
      if (chosen !== null) return chosen;
      let text = "";
      let visited = 0;
      const walk = (node, root) => {
        if (visited > MAX_NODES || text.length > max) return;
        visited += 1;
        if (node.nodeType === 3) {
          text += node.nodeValue || "";
          return;
        }
        if (!isElement(node)) return;
        if (node.namespaceURI === SVG) {
          if (!SVG_TEXT.has(node.localName)) return;
        } else if (NEVER_DRAWN.has(String(node.tagName).toUpperCase())) {
          return;
        }
        if (!root && hidden(node)) return;
        for (const child of node.childNodes) walk(child, false);
      };
      if (isElement(element)) walk(element, true);
      return clean(text, max);
    };
    // The short text right beside an unnamed control: the sibling before or
    // after it when that is plain text and no control, else the text of its
    // parent outside it. Empty when there is none, or it is long.
    const nearbyTextOf = (element, max = 40) => {
      if (!isElement(element)) return "";
      const fits = (text) => text && text.length <= max && /\p{L}/u.test(text);
      for (const sibling of [element.previousElementSibling, element.nextElementSibling]) {
        if (!isElement(sibling) || hidden(sibling)) continue;
        if (sibling.matches(CONTROL) || sibling.querySelector(CONTROL)) continue;
        const text = shownTextOf(sibling, 200);
        if (fits(text)) return text;
      }
      const parent = element.parentElement;
      if (!parent) return "";
      let own = "";
      for (const child of parent.childNodes) {
        if (child.nodeType === 3) own += child.nodeValue || "";
      }
      own = clean(own, 200);
      return fits(own) ? own : "";
    };
    // The first words of the row or card an unnamed control sits in, so the
    // alike controls of a list are told apart (a ticket shop's "+" beside
    // "Adult" and beside "Child"): in the nearest element around it that
    // shows words outside any control, the first of them in reading order,
    // when that element is small (a row or a card, not the page). Never a
    // control's own words, nor a field's value. At most `max` characters,
    // cut between words, never inside one: empty when there are none, or
    // when the first is longer (a key whose first 40 characters were read
    // as a row's words, while the page's text masked the key).
    const ROW_MAX_CHARS = 400;
    const rowTextOf = (element, max = 40) => {
      if (!isElement(element)) return "";
      const firstWords = (container) => {
        let found = "";
        let visited = 0;
        const walk = (node) => {
          if (found || visited > MAX_NODES) return;
          visited += 1;
          if (node.nodeType === 3) {
            const text = clean(node.nodeValue || "", 200);
            if (/\p{L}/u.test(text)) found = text;
            return;
          }
          if (!isElement(node) || node === element) return;
          if (node.namespaceURI === SVG) {
            if (!SVG_TEXT.has(node.localName)) return;
          } else if (NEVER_DRAWN.has(String(node.tagName).toUpperCase())) {
            return;
          }
          // A field's words are its value, whatever draws it.
          const editable = node.isContentEditable === true ||
            String(node.getAttribute("contenteditable") ?? "false").trim().toLowerCase() !== "false";
          if (hidden(node) || node.matches(CONTROL) || editable) return;
          for (const child of node.childNodes) walk(child);
        };
        for (const child of container.childNodes) walk(child);
        return found;
      };
      const doc = element.ownerDocument;
      for (let node = element.parentElement, depth = 0; node && depth < 8; node = node.parentElement, depth += 1) {
        if (node === doc.body || node === doc.documentElement) return "";
        if (shownTextOf(node, ROW_MAX_CHARS + 1).length > ROW_MAX_CHARS) return "";
        const words = firstWords(node);
        if (!words) continue;
        if (words.length <= max) return words;
        const end = words.slice(0, max + 1).lastIndexOf(" ");
        return end > 0 ? words.slice(0, end) : "";
      }
      return "";
    };
    // The heading of the card an unnamed control sits in ("Entree museum"),
    // for a card whose first words name nothing the reading can use: one
    // larger than a row, one whose words sit across a shadow root (a card
    // drawn by a web component, or a button inside one), or one whose first
    // words are no words at all. It is the one heading (h2 to h6, or a
    // heading role below level one) of the nearest element around the
    // control, in the tree as it is drawn (through slots and open shadow
    // roots), that holds any: none when that element holds more than one (a
    // list of cards) or is as big as a page part. Never a heading inside the
    // control, a hidden one, or the page's own title. At most `max`
    // characters, cut between words.
    const CARD_MAX_CHARS = 2_000;
    const MAX_CARD_NODES = 2_000;
    const flatParentOf = (node) => {
      if (!node) return null;
      if (node.assignedSlot) return node.assignedSlot;
      if (node.parentElement) return node.parentElement;
      const root = node.parentNode;
      return root && root.nodeType === 11 && isElement(root.host) ? root.host : null;
    };
    const isHeading = (node) => {
      if (/^H[2-6]$/.test(String(node.tagName).toUpperCase())) return true;
      const role = String(node.getAttribute("role") || "").trim().toLowerCase().split(/\s+/)[0];
      return role === "heading" && String(node.getAttribute("aria-level") || "").trim() !== "1";
    };
    // The shown headings in `container`, as drawn, outside `element`: at
    // most two, enough to tell one from many.
    const headingsIn = (container, element) => {
      const found = [];
      let visited = 0;
      const walk = (node) => {
        if (found.length > 1 || visited > MAX_CARD_NODES || !isElement(node) || node === element) return;
        visited += 1;
        if (node.namespaceURI === SVG || NEVER_DRAWN.has(String(node.tagName).toUpperCase()) || hidden(node)) return;
        if (isHeading(node)) {
          found.push(node);
          return;
        }
        if (node.shadowRoot) for (const child of node.shadowRoot.children) walk(child);
        for (const child of node.children) walk(child);
      };
      if (container.shadowRoot) for (const child of container.shadowRoot.children) walk(child);
      for (const child of container.children) walk(child);
      return found;
    };
    // A heading's words, read as drawn: slotted words too, and of an icon
    // inside it only the text an svg draws, never its metadata, title or
    // description ("image/svg+xml").
    const headingWordsOf = (heading, max) => {
      let text = "";
      let visited = 0;
      const walk = (node) => {
        if (visited > MAX_NODES || text.length > max * 4) return;
        visited += 1;
        if (node.nodeType === 3) {
          text += node.nodeValue || "";
          return;
        }
        if (!isElement(node)) return;
        if (node.namespaceURI === SVG) {
          if (!SVG_TEXT.has(node.localName)) return;
        } else if (NEVER_DRAWN.has(String(node.tagName).toUpperCase())) {
          return;
        }
        if (hidden(node)) return;
        if (String(node.localName).toLowerCase() === "slot" && typeof node.assignedNodes === "function") {
          const assigned = node.assignedNodes({ flatten: true });
          if (assigned.length) {
            for (const child of assigned) walk(child);
            return;
          }
        }
        const children = node.shadowRoot ? node.shadowRoot.childNodes : node.childNodes;
        for (const child of children) walk(child);
      };
      walk(heading);
      return clean(text, max * 4);
    };
    // `pass`, when given, is a Map that one pass over a page shares between
    // the controls it names (a reading, made in one go while the page stands
    // still): what each element around them answers, too big for a card or
    // the headings it holds, is worked out once. A seat map's hundreds of
    // unnamed seats each walked the same parts of the page again, and its
    // reading took twice as long.
    const cardHeadingOf = (element, max = 60, pass = null) => {
      if (!isElement(element)) return "";
      const doc = element.ownerDocument;
      const shared = pass && typeof pass.get === "function" && typeof pass.set === "function" ? pass : null;
      const partOf = (node) => {
        let part = shared.get(node);
        if (part === undefined) {
          const big = shownTextOf(node, CARD_MAX_CHARS + 1).length > CARD_MAX_CHARS;
          part = { big, headings: big ? [] : headingsIn(node, null) };
          shared.set(node, part);
        }
        return part;
      };
      // A heading inside the control is never its card's: a part's shared
      // headings are used only when none of them is.
      const inControl = (heading) => {
        for (let node = heading, depth = 0; isElement(node) && depth < 64; node = flatParentOf(node), depth += 1) {
          if (node === element) return true;
        }
        return false;
      };
      for (let node = flatParentOf(element), depth = 0; isElement(node) && depth < 12; node = flatParentOf(node), depth += 1) {
        if (node === doc.body || node === doc.documentElement) return "";
        const role = String(node.getAttribute("role") || "").trim().toLowerCase();
        if (String(node.tagName).toUpperCase() === "MAIN" || role === "main") return "";
        if (String(node.localName).toLowerCase() === "slot") continue;
        const part = shared ? partOf(node) : null;
        if (part ? part.big : shownTextOf(node, CARD_MAX_CHARS + 1).length > CARD_MAX_CHARS) return "";
        const headings = part && !part.headings.some(inControl) ? part.headings : headingsIn(node, element);
        if (headings.length > 1) return "";
        if (headings.length === 0) continue;
        const words = headingWordsOf(headings[0], max);
        if (!words || !/\p{L}/u.test(words)) return "";
        if (words.length <= max) return words;
        const end = words.slice(0, max + 1).lastIndexOf(" ");
        return end > 0 ? words.slice(0, end) : "";
      }
      return "";
    };
    return { shownTextOf, nearbyTextOf, rowTextOf, cardHeadingOf };
  }

  function idLike(segment) {
    return /^\d{1,20}$/.test(segment) ||
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(segment) ||
      /^[0-9a-f]{8,}$/i.test(segment) ||
      redaction.looksRandom(segment, 12);
  }

  /** Risky GET addresses; search terms never count. Returns null when ordinary. */
  function classifyAddress(value) {
    let parsed;
    try {
      parsed = new URL(value);
    } catch {
      return null;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const decode = (part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    };
    const segments = parsed.pathname.split("/").filter(Boolean).map((segment) => decode(segment).toLowerCase());
    const queryEntries = [];
    for (const pair of parsed.search.replace(/^\?/, "").split("&").filter(Boolean)) {
      const [rawKey, ...rest] = pair.split("=");
      const key = decode(rawKey).toLowerCase();
      if (SEARCH_QUERY_KEYS.has(key)) continue;
      queryEntries.push([key, decode(rest.join("="))]);
    }
    const last = segments[segments.length - 1] || "";
    if (FILE_EXTENSION.test(last) || segments.some((segment) => segment.includes("datev"))) {
      return ask("download", "file address");
    }
    for (const segment of segments) {
      if (RISKY_SIGN_OUT.test(segment) || segment.startsWith("logout") || segment.startsWith("signout")) {
        return ask("destructive", "sign-out or unsubscribe address");
      }
      if (/export|download|herunterladen/.test(segment)) {
        return ask("download", "export address");
      }
    }
    if (queryEntries.some(([key, item]) => /^(?:export|download)$/.test(key) ||
      (key === "format" && /^(?:csv|tsv|xlsx?|json|xml|pdf|zip|ofx|qif)$/i.test(item)))) {
      return ask("download", "export address");
    }
    const hasIdQuery = queryEntries.some(([key, item]) => /(?:^|_)(?:id|token|code|key|uid|ref)$/.test(key) && item && idLike(item));
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index];
      const tokenCategory = TOKEN_LINK_SEGMENTS.get(segment);
      const next = segments[index + 1];
      if (tokenCategory && ((next && redaction.looksRandom(next, 16)) ||
        queryEntries.some(([key, item]) => /token|code|key|t$/.test(key) && redaction.looksRandom(item, 16)))) {
        return ask(tokenCategory, "link with a one-time token");
      }
      const actionCategory = ACTION_SEGMENTS.get(segment);
      if (!actionCategory) continue;
      const previous = segments[index - 1];
      if ((next && idLike(next)) || (previous && idLike(previous)) || hasIdQuery) {
        return ask(actionCategory, "action address");
      }
    }
    return null;
  }

  // At most this many entries, with names and values of at most this many
  // characters each, may go with a free search; a form that sends more asks.
  const FREE_SEARCH_MAX_ENTRIES = 64;
  const FREE_SEARCH_MAX_CHARS = 4096;
  const LOCAL_HOST_NAME = /(?:^|\.)(?:localhost|local|internal|lan|home|intranet|localdomain|home\.arpa)$/i;
  const PRIVATE_IPV4_BLOCKS = [
    [0x00000000, 8], [0x0a000000, 8], [0x64400000, 10], [0x7f000000, 8], [0xa9fe0000, 16],
    [0xac100000, 12], [0xc0000000, 24], [0xc0000200, 24], [0xc0a80000, 16], [0xc6120000, 15],
    [0xc6336400, 24], [0xcb007100, 24], [0xe0000000, 4], [0xf0000000, 4],
  ];

  function httpUrl(value) {
    try {
      const parsed = new URL(cleanText(value));
      return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname &&
        !parsed.username && !parsed.password ? parsed : null;
    } catch {
      return null;
    }
  }

  // A host name or address literal a step may reach without a prompt: never
  // loopback, private, link-local, CGNAT, multicast, reserved or documentation
  // addresses, never a local name (localhost, *.local, a single label), and,
  // to keep the test simple, never an IPv6 literal. Judged on the literal
  // only; the hosted browser's egress proxy checks the address it connects to.
  function isPublicHost(hostname) {
    const host = String(hostname || "").toLowerCase().replace(/\.+$/, "");
    if (!host || host.startsWith("[") || host.includes(":")) return false;
    const octets = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (octets) {
      const parts = octets.slice(1).map(Number);
      if (parts.some((part) => part > 255)) return false;
      const value = ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
      return !PRIVATE_IPV4_BLOCKS.some(([base, bits]) => {
        const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
        return ((value & mask) >>> 0) === ((base & mask) >>> 0);
      });
    }
    return host.includes(".") && !LOCAL_HOST_NAME.test(host);
  }

  // A value that the redaction rules would mask: a known key format, a
  // random-looking run, a UUID or long hex value, or a code next to a code
  // word.
  function looksKeyLike(value) {
    return redaction.redactText(value, { strict: true }).masked > 0;
  }

  // The address a GET form sends: the browser replaces the action's query
  // with the form's entries, so a hidden "format=csv" is part of it and the
  // action's own query is not. Null for entries that are not name-value
  // strings within the limits, or that look like a key on their own or next
  // to their name ("code=482910").
  function getSubmissionAddress(action, submittedEntries) {
    if (!Array.isArray(submittedEntries) || submittedEntries.length > FREE_SEARCH_MAX_ENTRIES) return null;
    const entries = [];
    for (const entry of submittedEntries) {
      if (!Array.isArray(entry) || entry.length !== 2) return null;
      const [name, value] = entry;
      if (typeof name !== "string" || typeof value !== "string" ||
        name.length > FREE_SEARCH_MAX_CHARS || value.length > FREE_SEARCH_MAX_CHARS) return null;
      if (looksKeyLike(value) || looksKeyLike(`${name}=${value}`)) return null;
      entries.push([name, value]);
    }
    const sent = new URL(action.href);
    sent.search = new URLSearchParams(entries).toString();
    return sent.href;
  }

  /**
   * Enter in a site's own search box, or typing into it with submit, that a
   * host may let go without a prompt under routine browsing. All of these
   * hold, judged on the submission the browser makes (formSubmission.js):
   * - the classifier allows the submit as a same-site GET search (a search
   *   field by structure, no risk word in the form's labels, not a sign-in
   *   form);
   * - the field submits its form by Enter (implicit submission), and the
   *   browser does submit it: not a field inside a submit button, not a
   *   blocked submission, not a search box that has no form;
   * - the submission is a GET in the same tab, not a dialog;
   * - its address has the page's own origin (scheme, host and port) and is
   *   public;
   * - `submittedEntries` are the [name, value] pairs it sends, the field
   *   with the typed text and the form's other controls, hidden ones and
   *   the default button included: at most 64, each a pair of strings the
   *   redaction rules leave alone, alone and as "name=value";
   * - the address it sends, the action with those entries as its query, is
   *   not a risky address (sign-out, export or file format, a one-time
   *   link, an action address), as a navigation there would not be.
   * The host keeps its own checks: the link-only list, routine browsing
   * itself and a guard that lets no form post leave the tab during the step.
   */
  function isFreeSiteSearch(target, pageUrl, submittedEntries) {
    const facts = target && typeof target === "object" ? target : {};
    if (!cleanText(facts.formOwnerIdentity) || facts.formSubmission !== "implicit" || facts.formSubmits !== true) {
      return false;
    }
    if (facts.formNewWindow === true || lower(facts.formMethod) !== "get") return false;
    const verdict = classifySubmit(facts, { pageUrl });
    if (verdict.verdict !== "allow" || verdict.category !== "search") return false;
    const action = httpUrl(facts.formActionUrl);
    const page = httpUrl(pageUrl);
    if (!action || !page || action.origin !== page.origin) return false;
    if (!isPublicHost(action.hostname) || classifyAddress(action.href)) return false;
    const sent = getSubmissionAddress(action, submittedEntries);
    return sent !== null && !classifyAddress(sent);
  }

  function isSamePageAnchor(href, pageUrl) {
    if (!pageUrl) return false;
    try {
      const target = new URL(href);
      const page = new URL(pageUrl);
      return Boolean(target.hash !== "" || href.endsWith("#")) &&
        target.origin === page.origin && target.pathname === page.pathname && target.search === page.search;
    } catch {
      return false;
    }
  }

  function classifyActivation(target, ctx) {
    const tag = lower(target.tag);
    const role = lower(target.role);
    const type = lower(target.type);
    const label = labelOf(target);
    const names = namesOf(target.ariaLabel, target.text, target.title, target.value);
    const areas = areasOf(target);
    const inDialog = areas.includes("dialog");

    if (tag === "input" && type === "file") return refuse("upload", "file chooser");

    // A whole row's label is the text of every control in it, so a row is
    // never a reveal control because a button inside it says "Anzeigen". A
    // row in a credential context still asks as "may show a secret" below.
    const rowTarget = ["tr", "li"].includes(tag) || ["row", "listitem"].includes(role);
    const revealLike = !rowTarget && (REVEAL.test(label) || REVEAL_ICON.test(cleanText(target.iconHint)));
    const plainHttpLink = isPlainHttpLink(target);
    // A link to another page ("View invoice", "View documentation") is a
    // reveal only when its own label names a credential; otherwise the page
    // it opens is checked on its own.
    if (revealLike && (plainHttpLink ? credentialNoun.test(label) : credentialish(target, label))) {
      return refuse("reveal_secret", "reveal or copy control in a credential context");
    }

    // Clicking into a field only focuses it; typing is classified on its own.
    // A field inside a submit button is the exception: the click submits.
    if (isEditable(target) && !isSubmitControl(target) && !FEDERATED_SIGN_IN.test(label)) {
      return allow("focus", "focus a field");
    }

    if (FEDERATED_SIGN_IN.test(label)) return refuse("sign_in", "sign-in with another account");
    if (isSubmitControl(target) && isSignInForm(target)) return refuse("sign_in", "sign-in form submit");
    // A bare "Log in" button only signs in inside a form with a password
    // field. A header button or link that opens the sign-in page stays free
    // of this refusal, so the agent can reach the page and hand it over.
    if (!plainHttpLink && isButtonLike(target) && SIGN_IN_EXACT.test(label) && target.formHasPassword === true) {
      return refuse("sign_in", "sign-in button");
    }

    // Accepting a cookie or consent banner is never Octo's step, whatever the
    // control is: a button, a purpose's toggle or a link, which would
    // otherwise pass as plain navigation below. A tab only shows part of the
    // banner. An accept limited to the necessary cookies or to a selection
    // saves a refusal, so it asks once, in every mode, as a link too
    // (`consentLimited`: the banner's own answer, as its accept is).
    const consent = target.consentContext === true && role !== "tab" ? consentStep(target, label) : null;
    if (consent === "accept") return refuse("consent", "accept in a consent banner");
    if (consent === "limited") {
      const step = classifyActivation({ ...target, consentContext: false }, ctx);
      if (step.verdict === "allow") return { ...ask("change", "limited accept in a consent banner"), commit: true, consentLimited: true };
      return { ...step, ...(step.verdict === "ask" && step.category === "change" ? { commit: true } : {}), consentLimited: true };
    }

    const href = cleanText(target.href);
    if (href) {
      const risky = classifyAddress(href);
      if (risky) return risky;
      let protocol = "";
      try {
        protocol = new URL(href).protocol;
      } catch {
        protocol = "";
      }
      if (target.download === true || (protocol === "http:" || protocol === "https:") && FILE_EXTENSION.test(new URL(href).pathname)) {
        return ask("download", "download link");
      }
      // A link inside a credential row or dialog may open the secret; a link
      // elsewhere under a credential heading is ordinary navigation.
      const credentialEntry = target.credentialContext === true && (target.row === true || inDialog);
      const plain = target.linkSelf === true &&
        (protocol === "http:" || protocol === "https:") &&
        !isSamePageAnchor(href, ctx && ctx.pageUrl) &&
        !credentialEntry &&
        !["button", "menuitem", "menuitemcheckbox", "menuitemradio", "switch", "checkbox", "radio", "tab", "option"].includes(role);
      if (plain) {
        // Words only add risk: a link named "Delete", "Pay now" or "Abmelden"
        // can run a script or a data-method request whatever its address.
        const linkCategory = categoryOfLabel(label, names, true);
        if (linkCategory && linkCategory !== "may_show_secret") return ask(linkCategory, "labelled link");
        return allow("navigation", "plain link");
      }
    }

    // A submit control is checked before the disclosure rules: a submit
    // button that also opens a menu still submits its form.
    if (isSubmitControl(target)) {
      const risky = submissionAddressRisk(target);
      const submitLabel = `${label} ${cleanText(target.formSubmitLabels)}`;
      const named = categoryOfLabel(submitLabel, [...names, ...submitNamesOf(target)]);
      return ask(named || (risky && risky.category) || "change", "form submit");
    }

    const namedCategory = categoryOfLabel(label, names);
    // An icon-only control's icon adds risk the way a label word does. A
    // labelled control is judged by its words, so a navigation entry with a
    // cart or credit-card icon stays navigation.
    const iconCategory = !label && !rowTarget ? categoryOfIcon(target.iconHint) : null;
    const risky = riskyLabel(label, names) || iconCategory !== null;
    const editable = isEditable(target);
    if (!editable && !isValueWidget(target)) {
      if ((role === "tab" || tag === "summary" || target.menuOpener === true) && !risky && !inDialog) {
        return allow("disclosure", "tab, details or menu opener");
      }
      // A button that only opens or closes a side menu, menu or section, by
      // its own name or its icon ("Menü ein-/ausklappen", a hamburger). Next
      // to masked text or under a credential heading it may unfold a secret,
      // so it asks there as "may show a secret".
      if (!revealLike && !risky && !inDialog && !credentialish(target, label) && isToggleControl(target, label)) {
        return allow("disclosure", "menu or section toggle");
      }
      const inNavigationArea = areas.some((area) => NAVIGATION_AREAS.includes(area)) || areas.includes("pagination");
      if (inNavigationArea && !inDialog && PAGE_LABEL.test(label)) {
        return allow("navigation", "page number or next/previous");
      }
      const navigationItem = ["menuitem", "treeitem", "tab"].includes(role) || areas.some((area) => NAVIGATION_AREAS.includes(area));
      if (navigationItem && label && !riskyLabel(label, names) && !inDialog && target.credentialContext !== true) {
        return allow("navigation", "menu, tree, tab or navigation item");
      }
      // A cookie or consent banner's refusal, judged by where it sits (the
      // page describer's consent context) as well as its words: "Reject all"
      // in an editor's suggestions panel is no banner, and asks below. One
      // worded with an accept's verb ("Nichts akzeptieren", "Do not accept")
      // is one only beside an accept of the same banner.
      if (!cleanText(target.formOwnerIdentity) && target.consentContext === true && !lower(target.href) &&
          (CONSENT_REJECT_EXACT.test(label) || refusesBesideAnAccept(target))) {
        return { ...allow("dismiss", "cookie banner refusal"), consentRejection: true };
      }
      if (!cleanText(target.formOwnerIdentity) && DISMISS_EXACT.test(label)) {
        return allow("dismiss", "privacy-preserving dismissal");
      }
    }

    // A row's words come from the controls inside it; in a credential
    // context the row itself may open the secret.
    if (rowTarget && credentialish(target, label)) return ask("may_show_secret", "row in a credential context");
    if (namedCategory) return ask(namedCategory, "labelled control");
    if (iconCategory && iconCategory !== "commit") return ask(iconCategory, "icon-only control");
    if (credentialish(target, label)) return ask("may_show_secret", "entry in a credential context");
    // A script-driven save button has no form, so the form checks above miss
    // it; its commit word is what marks it. Menu items, tabs, tree items,
    // disclosure and menu openers and navigation-area items are structure:
    // a commit word there ("Neue Rechnung", "Start", "Neu") only keeps them
    // out of the free rules above, as it did before. So are lists and their
    // options: a list labelled "Start" or an option named "Next week" holds a
    // value, and its words name that value, not a step.
    const structural = ["menuitem", "menuitemcheckbox", "menuitemradio", "treeitem", "tab", "option"].includes(role) ||
      isList(target) ||
      tag === "summary" ||
      target.menuOpener === true ||
      areas.some((area) => NAVIGATION_AREAS.includes(area));
    // The words at the end of a name that only say where it opens ("in a new
    // tab", "(opens in a new window)") commit nothing: an events page's
    // cards, buttons named "Open Winter Market on the Old Square in a new
    // tab", each asked as a commit button, by the "new" of "a new tab". The
    // commit words are read in the name without them, for a control with no
    // address outside a form, a dialog, a row, a credential context and a
    // consent notice; anywhere else the name is read whole, as before. The
    // click still asks as a change, and a risk word anywhere in the name
    // asks as it did. A name that says it opens something never makes a
    // script's button navigation: "Open …" and "View …" also name a trade, a
    // door and a code.
    const readsWhole = inDialog || inForm(target) || rowTarget || Boolean(href) || target.download === true ||
      target.consentContext === true || credentialish(target, label);
    const commitNames = readsWhole ? names : names.map(withoutNewTabWords);
    const commitLabel = readsWhole ? label : commitNames.join(" ");
    if (!structural && (isCommitLabel(commitLabel, commitNames) || COMMIT_NOUN.test(label) || iconCategory === "commit")) {
      return { ...ask("change", "control"), commit: true };
    }
    return ask("change", "control");
  }

  function classifyTyping(target, ctx) {
    const tag = lower(target.tag);
    const type = lower(target.type);
    if (tag === "input" && type === "file") return refuse("upload", "file chooser");
    if (ctx && ctx.sensitive === true) return refuse("sensitive", "sensitive field");
    const autocomplete = lower(target.autocomplete);
    if (target.formHasPassword === true && type !== "password") {
      // Only the account identifier of a form with a password field: an email
      // field, a field marked as the username, or the text field right before
      // the password. Other fields of a sign-up form stay ordinary.
      const identifier = type === "email" ||
        /(?:^|\s)(?:username|email|webauthn)(?:\s|$)/.test(autocomplete) ||
        target.signInIdentifier === true;
      if (identifier) return refuse("sign_in", "sign-in identifier field");
    } else if (/(?:^|\s)(?:username|webauthn)(?:\s|$)/.test(autocomplete)) {
      // Email-first sign-in shows the username field before any password field.
      return refuse("sign_in", "sign-in identifier field");
    }
    if (isSearchField(target)) return allow("search", "search field");
    const labels = cleanText(`${cleanText(target.formSubmitLabels)} ${cleanText(target.formActionText)}`);
    if ((target.contentEditable === true || tag === "textarea") && isMessageLabel(labels, submitNamesOf(target))) {
      return ask("message", "message field");
    }
    return ask("change", "field");
  }

  // Choosing `ctx.option` in a list: like a click on a radio button named by
  // the list's own label and that option. Signing in with another account
  // ("Sign in with GitHub") is the person's step, as a click on the same words
  // is. Their risk words ask in their category ("Payment method", "Delete
  // selected"), in a credential context it may show a secret, and in a cookie
  // banner an option that accepts is refused. Nothing else asks more than an
  // ordinary change, and never as a commit: "Start", "Next week" and "Yes"
  // name values. The list's other options never count. The host checks that
  // the target is a list.
  function classifyChoice(target, ctx) {
    if (ctx && ctx.sensitive === true) return refuse("sensitive", "sensitive field");
    const option = cleanText(ctx && ctx.option);
    const label = cleanText([target.ariaLabel, target.title, option].filter(Boolean).join(" "));
    // The option, or the list's own name followed by it ("Sign in with" and
    // "GitHub").
    if ([target.ariaLabel, target.title].some((name) => FEDERATED_SIGN_IN.test(cleanText(`${cleanText(name)} ${option}`)))) {
      return refuse("sign_in", "sign-in with another account");
    }
    if (target.consentContext === true) {
      const consent = consentStep({ text: option }, option);
      if (consent === "accept") return refuse("consent", "accepting option in a consent banner");
      if (consent === "limited") return { ...ask("change", "limited accept in a consent banner"), commit: true };
    }
    const named = categoryOfLabel(label, namesOf(target.ariaLabel, target.title, option));
    if (named) return ask(named, "labelled list choice");
    if (credentialish(target, label)) return ask("may_show_secret", "list in a credential context");
    return ask("change", "choose an option");
  }

  // A field the person fills to sign in, which the agent never types into: a
  // password or one-time code field (isOneTimeCodeField), or the account
  // identifier the typing rules above refuse (a form's field right before its
  // password, an email field in a form with a password, an email-first
  // username field). A host names these so the agent pauses on them for the
  // person.
  function isSignInField(target) {
    const safeTarget = target && typeof target === "object" ? target : {};
    if (lower(safeTarget.tag) !== "input" || !TEXT_INPUT_TYPES.has(lower(safeTarget.type))) return false;
    if (lower(safeTarget.type) === "password") return true;
    if (/(?:^|\s)current-password(?:\s|$)/.test(lower(safeTarget.autocomplete))) return true;
    if (isOneTimeCodeField(safeTarget)) return true;
    return classifyTyping(safeTarget, {}).code === REFUSALS.sign_in.code;
  }

  // Whether a field `autocomplete="one-time-code"` marks holds a one-time
  // code. The mark alone is no sign of one: sites also put it on plain fields
  // (a journey planner's stops) to keep the browser's autofill out of them.
  // With the mark, a field holds a code when it shows a sign of one of its
  // own: its names (its label, name, id, placeholder or title, a camel-cased
  // name read as its words) name a code (the redaction module's code words:
  // "code", "PIN", "TAN", "Bestätigungscode", never "Postcode"), a credential
  // (its credential words: "token", "Einmalpasswort") or a password or a
  // code's step ("verify", "two-factor"); it sits under a heading, dialog or
  // row that names a credential; it takes digits (input mode numeric, decimal
  // or tel, a tel or number field, or a pattern of digits alone); it holds at
  // most 10 characters (maxlength or size); or its form holds a password or
  // sign-in field. A field with none of these that opens a list as a person
  // types (a combobox, aria-autocomplete list or both, a datalist, or a list
  // it names) holds no code, whatever is typed: a code's field offers no
  // list. Any other holds one when it is the only field a person types into
  // in its form (or, in no form, on the page): a code's step asks for nothing
  // else, in whatever language it is labelled, while a planner asks for two
  // stops; or when the text a step types into it (`ctx.typed`) reads as a
  // code: digits alone, or one word that mixes letters and digits. A host
  // that reports no shape for the field (`fieldShape`), or a rule made
  // without its words, keeps the mark as the sign, as it was.
  // Passwords, card fields and a secret's words stay the hosts' own rules.
  // Runs inside the page too (a host sends its source with the words), so it
  // uses nothing from this file's scope.
  function oneTimeCodeRulesInPage(codeWordSource, credentialWordSource) {
    const known = [codeWordSource, credentialWordSource].every((source) => typeof source === "string" && source !== "");
    const CODE_WORD = new RegExp(known ? codeWordSource : "(?!)", "iu");
    const CREDENTIAL_WORD = new RegExp(known ? credentialWordSource : "(?!)", "iu");
    const STEP_WORD = /(?<![\p{L}\p{N}])(?:passw(?:ord|ort)s?|kennw(?:ort|örter)|totp|one[\s_-]*time|verif\p{L}*|authenticat\p{L}*|two[\s_-]*factor|2[\s_-]*step)(?![\p{L}\p{N}])/iu;
    const text = (value) => (typeof value === "string" ? value : "");
    const lowered = (value) => text(value).trim().toLowerCase();
    const short = (value) => Number.isSafeInteger(value) && value > 0 && value <= 10;
    return {
      isOneTimeCodeField(target, ctx) {
        const field = target && typeof target === "object" ? target : {};
        if (!lowered(field.autocomplete).split(/\s+/).includes("one-time-code")) return false;
        const shape = field.fieldShape;
        if (!known || !shape || typeof shape !== "object" || Array.isArray(shape)) return true;
        // "otpCode" reads as "otp Code", as "otp_code" and "otp-code" do.
        const names = [field.ariaLabel, field.name, field.id, field.placeholder, field.title].map(text).join(" ")
          .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2");
        if (CODE_WORD.test(names) || CREDENTIAL_WORD.test(names) || STEP_WORD.test(names) || field.credentialContext === true) {
          return true;
        }
        const type = lowered(field.type);
        if (type === "tel" || type === "number" || ["numeric", "decimal", "tel"].includes(lowered(field.inputMode))) {
          return true;
        }
        // A pattern of digits alone: \d or [0-9], each with a count, anchored or not.
        if (/^\^?(?:(?:\\d|\[0-9\]|\[\\d\])(?:[*+?]|\{\d+(?:,\d*)?\})?)+\$?$/.test(text(shape.pattern).trim())) return true;
        if (short(shape.maxLength) || short(shape.size)) return true;
        if (field.formHasPassword === true || shape.formSignIn === true) return true;
        if (shape.opensList === true) return false;
        if (shape.alone !== false) return true;
        // Digits alone, in groups too ("482 910"), or one word of four or
        // more characters that mixes letters and digits ("K7X2QP", "a1b2-c3d4").
        const typed = ctx && typeof ctx.typed === "string" ? ctx.typed.trim() : "";
        if (/^\p{Nd}+$/u.test(typed.replace(/[\s-]+/g, ""))) return true;
        const word = typed.replace(/-/g, "");
        return /^[\p{L}\p{Nd}]{4,}$/u.test(word) && /\p{L}/u.test(word) && /\p{Nd}/u.test(word);
      },
    };
  }
  const oneTimeCodeRules = oneTimeCodeRulesInPage(redaction.CODE_WORD_SOURCE, redaction.CREDENTIAL_CONTEXT_SOURCE);
  function isOneTimeCodeField(target, ctx) {
    return oneTimeCodeRules.isOneTimeCodeField(target, ctx);
  }

  // A link or button that only opens a site's sign-in page: named exactly
  // "Sign in" ("Log in", "Anmelden", …), outside any form with a password
  // field and never a form's submit button (an email-first form's "Sign in"
  // sends it), the header control the activation rules above leave free so
  // the agent can reach the page and hand it over. A host names it on a page
  // with no sign-in fields yet, so a sign-in the person needs gets to them.
  function isSignInOpener(target) {
    const safeTarget = target && typeof target === "object" ? target : {};
    if (safeTarget.formHasPassword === true || isEditable(safeTarget) || isSubmitControl(safeTarget)) return false;
    const linkLike = lower(safeTarget.tag) === "a" || lower(safeTarget.role) === "link";
    if (!linkLike && !isButtonLike(safeTarget)) return false;
    return [safeTarget.ariaLabel, safeTarget.text, safeTarget.title]
      .some((name) => SIGN_IN_EXACT.test(cleanText(name)));
  }

  function classifySubmit(target, ctx) {
    if (ctx && ctx.sensitive === true) return refuse("sensitive", "sensitive field");
    if (isSignInForm(target)) return refuse("sign_in", "sign-in form submit");
    const labels = cleanText(`${cleanText(target.formSubmitLabels)} ${cleanText(target.formActionText)}`);
    const owned = Boolean(cleanText(target.formOwnerIdentity));
    const named = categoryOfLabel(labels, submitNamesOf(target));
    if (isSearchField(target) && !named) {
      if (!owned) return allow("search", "search without a form");
      if (isSameSiteGetSubmission(target, ctx)) return allow("search", "same-site GET search");
    }
    if (named) return ask(named, "form submit");
    const risky = submissionAddressRisk(target);
    if (risky) return ask(risky.category, "form submit to a risky address");
    const tag = lower(target.tag);
    if (!owned && (target.contentEditable === true || tag === "textarea" || lower(target.role) === "textbox")) {
      return ask("message", "Enter in a composer");
    }
    return ask("change", "form submit");
  }

  function classifyPress(target, ctx) {
    const key = ctx && typeof ctx.key === "string" ? ctx.key : "";
    if (FREE_KEYS.has(key)) return allow("keyboard", "navigation key");
    if (ARROW_KEYS.has(key)) {
      return isValueWidget(target) ? ask("change", "arrow key on a value control") : allow("keyboard", "arrow key");
    }
    const editable = isEditable(target);
    if (key === "Backspace" || key === "Delete") {
      // Off a field these keys delete the selected mail, file or row.
      return editable ? classifyTyping(target, ctx) : ask("destructive", "delete key on a selection");
    }
    if (key === "Enter") return editable ? classifySubmit(target, ctx) : classifyActivation(target, ctx);
    if (key === " ") return editable ? classifyTyping(target, ctx) : classifyActivation(target, ctx);
    return ask("change", "key");
  }

  function classifyStep(op, target, ctx) {
    const safeTarget = target && typeof target === "object" ? target : {};
    const context = ctx && typeof ctx === "object" ? ctx : {};
    switch (op) {
      case "navigate": {
        const risky = classifyAddress(typeof context.url === "string" ? context.url : "");
        return risky || allow("navigation", "address");
      }
      case "click":
        return classifyActivation(safeTarget, context);
      case "type":
        return classifyTyping(safeTarget, context);
      case "choose":
        return classifyChoice(safeTarget, context);
      case "submit":
        return classifySubmit(safeTarget, context);
      case "press":
        return classifyPress(safeTarget, context);
      default:
        return ask("change", "unknown step");
    }
  }

  function categoryTitle(category) {
    return CATEGORY_TITLES[category] || null;
  }

  function refusalFor(category) {
    return REFUSALS[category] || null;
  }

  return Object.freeze({
    CATEGORY_TITLES,
    classifyStep,
    classifyAddress,
    categoryTitle,
    refusalFor,
    stepLabels,
    unnamedControlName,
    controlNameRulesInPage,
    isPlaceholderName,
    isEditable,
    isSearchField,
    isSignInField,
    isOneTimeCodeField,
    oneTimeCodeRulesInPage,
    isSignInOpener,
    isFreeSiteSearch,
    isPublicHost,
  });
});
