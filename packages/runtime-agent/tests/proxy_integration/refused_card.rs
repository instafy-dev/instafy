//! A browser card a turn wrote that is refused for what its task says, through the real proxy
//! with an inert, localhost provider. A score question's answer read the league's text-only page,
//! said "I've opened a browser check of the official results." and wrote a card naming no page:
//! refused, with no retry beside the page it read, that line stood with no card and no browser
//! behind it (a local test, Nov 19). The turn now runs once more, told why, while its line reads
//! "Working…": the person gets the retry's card, which names its page, and never the first
//! answer's line. A turn with a card left to post is not run again: it posts that card, and never
//! the refused one.
//!
//! A retry's card that opens a page the turn found itself waits for the person, and the retry's
//! words show above it: a return policy's retry handed over the shop's own page and wrote what a
//! search result said, and the person read only the card (a local test, Nov 20). A retry's card
//! refused too is left out, and its words, told to stand alone, are all the person reads. After a
//! first attempt that searched or read, the retry is told to keep what that answer said it found
//! and couldn't read; after one that looked nothing up, whose every word was written for the
//! refused card, it answers from what its own read finds. Neither writes of a check still to come.
//!
//! The first answer's words go from the reply being written as the retry begins: they were
//! written for a card that never came. Any other answer asked for again stays until the retry's
//! words replace it (`pages_of_their_own_chats`).
//!
//! The retry fixes only the card: a price question's first attempt read the shop's page, and its
//! retry, on a thread of its own and told to "search first", read it all again (a local test,
//! Nov 20). It now runs on the first attempt's own thread, which holds what that attempt read,
//! with no shell and no web search, told which rule its card broke and what to name instead. A
//! first attempt that looked nothing up has nothing to write the card from: its retry keeps the
//! shell, told to find the page first.
//!
//! A page the reader couldn't read ends with its waiting card in every search state: a return
//! policy's turn read the shop's returns page, was refused by its robots.txt, and ended in the
//! words and the page's link with no card, so no retry ran and nothing opened the page (a local
//! test, Nov 23). Such an answer now runs once more the same way, asked only for the card, while
//! its words stay: they are a true account. A turn with a card beside the link is untouched.
//! That retry is asked only for the card, and only its card is posted, under the first answer's
//! words, code and links as they were: asked to keep its words, a news question's retry turned
//! "…but I couldn't read … directly" into what the refused page "has", and a review question's
//! dropped its other reviews' links and its offer (a local test, Nov 25). Its own words never
//! show while it runs, and the first answer's stay when its card opens by itself and when a file
//! changed while it ran. When it fails, or brings no card, the first answer stands as the turn's,
//! with no card, as it did with no retry. And a page refused early in a long read of several
//! pages, whose start the turn's events no longer hold, gets its card too.
//!
//! A card names only pages its turn was given. The stand-in turns find their pages as a turn's
//! reader and search would, and record them so in the turn's record of the addresses it was given
//! (`INSTAFY_TURN_GIVEN_DIR`); a retry's card naming a page nothing gave names its site's home
//! page instead (`AMadeUpPage`).

// The proxy fixtures of `tests/proxy_integration.rs`, as the evidence retry's own tests use them.
use crate::*;
use runtime_agent::jobs::ReplyDraft;
use std::sync::Mutex as StdMutex;

const CHILD: &str = "INSTAFY_REFUSED_CARD_TEST_CHILD";
const PROVIDER_KEY: &str = "inert-refused-card-provider-key";
const RESULTS_PAGE: &str = "https://scores.example/2026-11-18";
const FIRST_LINE: &str = "I've opened a browser check of the official results.";
const NAMES_NO_PAGE: &str = "Check the official results for the team's game on November 18, 2026, and tell me who won and the final score.";
const NAMES_ITS_PAGE: &str =
    "Open https://scores.example/2026-11-18 and read the team's final score.";
/// The same card where nothing gave the turn the results page: it names the site's home page.
const NAMES_THE_HOME_PAGE: &str = "Open https://scores.example/ and read the team's final score.";
/// A return policy asked beside the person's details, and the shop's own page a search found.
const POLICY_REQUEST: &str = "My email is ana@example.com and my order is 123-4567. What is the shop's return policy for it?";
const POLICY_NO_PAGE: &str = "Check the shop's return policy for my order.";
const POLICY_PAGE: &str = "Open https://shop.example/help/returns and explain the return policy that may apply to my order. Do not use or submit my email address or order number.";
/// The shop's own returns page, by its site and path as the turn's record keeps it.
const POLICY_SITE_PATH: &str = "shop.example/help/returns";
/// The results page, by its site and path as the turn's record keeps it.
const RESULTS_SITE_PATH: &str = "scores.example/2026-11-18";
const POLICY_WORDS: &str = "I found the shop's official returns page, but its site refused a direct read. A search result says unopened items can be returned within 365 days with proof of purchase; I couldn't check the full terms. The card opens the official page.";
/// A hotel asked for dates, and the retry's own card naming no page either.
const HOTEL_REQUEST: &str =
    "Find a hotel in the old town for 15 to 17 January, 2 adults, under 140 euros a night.";
const HOTEL_NO_PAGE: &str = "Check hotel availability in the old town for 15 to 17 January for 2 adults under 140 euros a night.";
const HOTEL_WORDS: &str = "One hotel's listing showed 139 euros a night in the search results, but its own page couldn't be read, so the dates and the price for two adults aren't confirmed.";
/// What the hotel's first answer said of a card that never came, and what a retry not told that
/// its words may stand alone says again.
const HOTEL_OPENED: &str =
    "I've opened a browser check for those dates; no reservation will be made.";
const STAND_ALONE: &str =
    "If this card is refused too, only your words show: make them stand alone.";
/// A price question whose first attempt read the shop's page, which the reader refused, then
/// wrote a card naming no page. The command reads as the reader's, so the runtime counts it as a
/// read; it finds no reader on its `PATH`, so nothing goes out, prints what stands in for the
/// read and writes nothing, so the turn changed no file.
const PRICE_REQUEST: &str = "What does the vacuum cost at the shop?";
const READ_OUTPUT: &str = "SHOP_PAGE_NOT_READ: the search page of the shop refused a direct read";
const READ_COMMAND: &str = "PATH=/nonexistent instafy web read 'https://shop.example/search?q=vacuum' --json 2>/dev/null || printf 'SHOP_PAGE_NOT_READ: the search page of the shop refused a direct read'";
const PRICE_HAND_OVER: &str = "I'm handing the shop's page to the browser to check the price.";
const PRICE_NO_PAGE: &str = "Check the vacuum's price at the shop.";
/// The retry's card names the shop's home page, as told for a page whose address would be a guess.
const PRICE_HOME_PAGE: &str = "Open https://shop.example and find the vacuum's price.";
const PRICE_WORDS: &str = "I couldn't read the vacuum's price on the shop's site.";
/// A return policy whose page on the shop's site the reader was refused by its robots.txt. The
/// command reads as the reader's, finds no reader on its `PATH`, so nothing goes out, and prints
/// the reader's own stop for that page.
const REFUSED_READ_COMMAND: &str = "PATH=/nonexistent instafy web read 'https://shop.example/help/returns' --json 2>/dev/null || printf '%s\\n' '{' ' \"pages\": [' '  {' '   \"requestedUrl\": \"https://shop.example/help/returns\",' '   \"status\": \"stopped\",' '   \"code\": \"robots\"' '  }' ' ]' '}'";
/// What the turn says of it: a few plain words and the page's link, as a page the reader
/// couldn't read ends.
const REFUSED_WORDS: &str = "I couldn't check the shop's return policy, so I can't confirm how it applies to your order. You can read the shop's [returns page](https://shop.example/help/returns).";
/// The card for that page, which names it by its address and leaves the person's details out.
const RETURNS_CARD: &str =
    "Open https://shop.example/help/returns and read the return policy that may apply to an order.";
/// A long read of two pages, the refused returns page first, then a read page whose text runs
/// past what the turn's events keep of a command's output, so its start, and the stop with it,
/// is gone from them.
const LONG_READ_COMMAND: &str = "PATH=/nonexistent instafy web read 'https://shop.example/help/returns' 'https://shop.example/help/contact' --json 2>/dev/null || printf '%s\\n%s\\n%s\\n%s\\n%s\\n%s\\n%s\\n%s\\n%s\\n%s\\n   \"text\": \"%9000s\"\\n%s\\n%s\\n%s\\n' '{' ' \"pages\": [' '  {' '   \"requestedUrl\": \"https://shop.example/help/returns\",' '   \"status\": \"stopped\",' '   \"code\": \"robots\"' '  },' '  {' '   \"requestedUrl\": \"https://shop.example/help/contact\",' '   \"status\": \"read\",' '' '  }' ' ]' '}'";
/// What a retry that leaves the card out says.
const WORDS_WITHOUT_A_CARD: &str = "I couldn't check the shop's return policy for your order.";
/// A read of two pages: the returns page refused by its robots.txt, and the contact page read.
const TWO_PAGE_READ_COMMAND: &str = "PATH=/nonexistent instafy web read 'https://shop.example/help/returns' 'https://shop.example/help/contact' --json 2>/dev/null || printf '%s\\n' '{' ' \"pages\": [' '  {' '   \"requestedUrl\": \"https://shop.example/help/returns\",' '   \"status\": \"stopped\",' '   \"code\": \"robots\"' '  },' '  {' '   \"requestedUrl\": \"https://shop.example/help/contact\",' '   \"status\": \"read\",' '   \"text\": \"Unopened items can be returned within 30 days.\"' '  }' ' ]' '}'";
/// What the turn says of the page it read, with its link, and of the refused page only what a
/// search result said of it, saying it couldn't read the page.
const READ_AND_REFUSED_WORDS: &str = "The shop's contact page says unopened items can be returned within 30 days. [Contact page](https://shop.example/help/contact)\n\nA search result for the shop's returns page also mentions free return labels, but I couldn't read the returns page directly. [Returns page](https://shop.example/help/returns)";
/// Its retry's words: what the search result said, given as what the refused page has.
const READ_AND_REFUSED_REWRITTEN: &str = "The shop's contact page says unopened items can be returned within 30 days. [Contact page](https://shop.example/help/contact)\n\nThe shop's returns page has free return labels. [Returns page](https://shop.example/help/returns)";
/// A review question whose two review pages the reader was refused by their robots.txt.
const REVIEWS_REQUEST: &str =
    "What do reviewers say about the phone? Main pros and cons, with sources.";
const REVIEWS_READ_COMMAND: &str = "PATH=/nonexistent instafy web read 'https://reviews.example/phone-review' 'https://tech.example/phone-review' --json 2>/dev/null || printf '%s\\n' '{' ' \"pages\": [' '  {' '   \"requestedUrl\": \"https://reviews.example/phone-review\",' '   \"status\": \"stopped\",' '   \"code\": \"robots\"' '  },' '  {' '   \"requestedUrl\": \"https://tech.example/phone-review\",' '   \"status\": \"stopped\",' '   \"code\": \"robots\"' '  }' ' ]' '}'";
/// The first review page, by its site and path as the turn's record keeps it.
const REVIEW_SITE_PATH: &str = "reviews.example/phone-review";
/// What the turn says: what a search said of one review, the other review's link, and an offer
/// to read the pages the person shares, with a short list beside it.
const REVIEWS_WORDS: &str = "Reviewers like the phone's design and software, and question its battery life and price.\n\nA web search found one review praising the screen and fast charging while flagging inconsistent cameras. I couldn't read the full review directly: [the review](https://reviews.example/phone-review).\n\nAnother result was [a second review](https://tech.example/phone-review), which I couldn't read either. I can give you a firmer breakdown if you share review pages you want me to use.";
const REVIEWS_SNIPPET: &str = "Pros: design, software\nCons: battery life, price";
/// Its retry's words: the second review's link and the offer gone, and no list.
const REVIEWS_REWRITTEN: &str = "Reviewers like the phone's design and software, and question its battery life and price.\n\nA web search found one review praising the screen and fast charging while flagging inconsistent cameras: [the review](https://reviews.example/phone-review).";
/// The card for the first review page.
const REVIEW_CARD: &str =
    "Open https://reviews.example/phone-review and read the review's main pros and cons.";
/// The line under the turn as its retry begins (runtime-agent `NO_CARD_RETRY_LINE`).
const NO_CARD_LINE: &str = "Retrying: the answer links a page Octo couldn't read, with no card to open it in Instafy's browser. The retry adds only the card.";
/// A return policy asked of a shop the person names by its address, whose help site's returns
/// page the reader was refused by its robots.txt.
const NAMED_SHOP_REQUEST: &str = "What does https://shop.example say about returns?";
const HELP_SITE_READ_COMMAND: &str = "PATH=/nonexistent instafy web read 'https://help.shop.example/returns' --json 2>/dev/null || printf '%s\\n' '{' ' \"pages\": [' '  {' '   \"requestedUrl\": \"https://help.shop.example/returns\",' '   \"status\": \"stopped\",' '   \"code\": \"robots\"' '  }' ' ]' '}'";
/// The help site's returns page, by its site and path as the turn's record keeps it.
const HELP_SITE_PATH: &str = "help.shop.example/returns";
const HELP_SITE_WORDS: &str = "I couldn't check the shop's return policy. You can read its [returns help page](https://help.shop.example/returns).";
/// Its retry's words: what the refused page has, which nothing read.
const HELP_SITE_REWRITTEN: &str = "The shop's returns help page has its return policy. [Returns help page](https://help.shop.example/returns)";
/// Its retry's card names the shop's own site, which the person's message gave: Studio opens such
/// a card by itself, and it doesn't wait for a press.
const NAMED_SHOP_CARD: &str = "Open https://shop.example and find the shop's return policy.";
/// A retry's words that say what the refused returns page has, which nothing read, beside a file
/// it wrote.
const REFUSED_REWRITTEN: &str = "The shop's returns page has its return policy, which I saved for you. [Returns page](https://shop.example/help/returns)";
/// The file that retry writes.
const RETRY_NOTE: &str = "returns-note.md";
/// What the retry after a refused card is told of its words (runtime-agent
/// `refused_card_retry_prompt`): after an attempt that searched or read, to keep what the first
/// answer said it found and couldn't read; after any attempt, to write nothing of a check still
/// to come, which is what a refused card's words were.
const KEEPS_WHAT_IT_FOUND: &str =
    "Keep what your previous answer said it found and couldn't read, with its links.";
const NO_CHECK_TO_COME: &str = "Write no sentence about a check still to come, or about a page given to the browser, opened in it or queued: the card says what happens next.";
/// What it was told before: to keep the first answer's words but a hand-over or "queued", also
/// after an attempt that looked nothing up, whose words were all for the refused card.
const KEEPS_THE_WORDS: &str = "Keep your previous answer's words";

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Case {
    /// The answer's one card names no page, beside the page it read.
    TheOnlyCard,
    /// A card that names its page stands beside the refused one.
    ACardLeft,
    /// The retry hands over a page the turn found itself, with what it read of it.
    AWaitingCard,
    /// The retry's card names no page either.
    RefusedTwice,
    /// The first attempt read a page before its card named none: the retry fixes only the card.
    AfterARead,
    /// The reader was refused the page the answer links, and the answer has no card: the retry
    /// adds only the card.
    NoCardForARefusedPage,
    /// The same, with the card beside the link.
    ACardForARefusedPage,
    /// The retry that adds the card fails at the provider: the first answer stands.
    CardRetryFails,
    /// The retry that adds the card answers without one: the first answer stands.
    CardRetryBringsNoCard,
    /// The refused page came first in a long read of two pages, whose start the turn's events
    /// no longer hold: the retry still adds its card.
    RefusedEarlyInALongRead,
    /// As [`Case::TheOnlyCard`], but nothing gave the turn the page its retry's card names.
    AMadeUpPage,
    /// The retry that adds the card also rewrites the words, saying what the refused page has:
    /// only its card is posted, under the first answer's words.
    CardRetryRewritesTheWords,
    /// The retry that adds the card drops a link, an offer and the answer's list: the first
    /// answer's words, links, offer and list stay, with the card.
    CardRetryDropsLinksAndAnOffer,
    /// The retry that adds the card names a site the person's message gave, which Studio opens by
    /// itself: the first answer's words still stay above it.
    CardRetryCardOpensByItself,
    /// The retry that adds the card also writes a file and words of its own: the first answer's
    /// words stay, with the card.
    CardRetryWritesAFile,
}

impl Case {
    fn test_name(self) -> &'static str {
        match self {
            Self::TheOnlyCard => {
                "evidence_retry::refused_card::a_turn_whose_only_card_is_refused_runs_once_more_and_posts_the_retrys_card_via_proxy"
            }
            Self::ACardLeft => {
                "evidence_retry::refused_card::a_turn_with_a_card_left_posts_it_and_never_the_refused_one_via_proxy"
            }
            Self::AWaitingCard => {
                "evidence_retry::refused_card::a_retrys_card_that_waits_for_the_person_shows_the_retrys_words_above_it_via_proxy"
            }
            Self::RefusedTwice => {
                "evidence_retry::refused_card::a_retry_whose_card_is_refused_too_ends_in_its_words_alone_via_proxy"
            }
            Self::AfterARead => {
                "evidence_retry::refused_card::a_refused_cards_retry_adds_no_search_and_no_read_via_proxy"
            }
            Self::NoCardForARefusedPage => {
                "evidence_retry::refused_card::a_page_its_reader_was_refused_that_the_answer_links_gets_its_waiting_card_via_proxy"
            }
            Self::ACardForARefusedPage => {
                "evidence_retry::refused_card::an_answer_with_the_card_for_a_page_its_reader_was_refused_is_untouched_via_proxy"
            }
            Self::CardRetryFails => {
                "evidence_retry::refused_card::a_failed_retry_for_a_missing_card_leaves_the_first_answer_via_proxy"
            }
            Self::CardRetryBringsNoCard => {
                "evidence_retry::refused_card::a_retry_that_brings_no_card_leaves_the_first_answer_via_proxy"
            }
            Self::RefusedEarlyInALongRead => {
                "evidence_retry::refused_card::a_page_refused_early_in_a_long_read_gets_its_waiting_card_via_proxy"
            }
            Self::AMadeUpPage => {
                "evidence_retry::refused_card::a_retrys_card_naming_a_page_nothing_gave_names_its_home_page_via_proxy"
            }
            Self::CardRetryRewritesTheWords => {
                "evidence_retry::refused_card::a_card_retry_that_rewrites_the_words_posts_only_its_card_under_the_first_words_via_proxy"
            }
            Self::CardRetryDropsLinksAndAnOffer => {
                "evidence_retry::refused_card::a_card_retry_that_drops_links_and_an_offer_keeps_every_link_the_offer_and_the_list_via_proxy"
            }
            Self::CardRetryCardOpensByItself => {
                "evidence_retry::refused_card::a_card_retry_whose_card_opens_by_itself_keeps_the_first_words_above_it_via_proxy"
            }
            Self::CardRetryWritesAFile => {
                "evidence_retry::refused_card::a_card_retry_that_writes_a_file_keeps_the_first_words_via_proxy"
            }
        }
    }

    /// The answer links a page its reader was refused, with no card for it: the retry is asked
    /// only for the card.
    fn misses_a_card(self) -> bool {
        matches!(
            self,
            Self::NoCardForARefusedPage
                | Self::CardRetryFails
                | Self::CardRetryBringsNoCard
                | Self::RefusedEarlyInALongRead
                | Self::CardRetryRewritesTheWords
                | Self::CardRetryDropsLinksAndAnOffer
                | Self::CardRetryCardOpensByItself
                | Self::CardRetryWritesAFile
        )
    }

    /// The first answer's words, of a case whose answer misses a card.
    fn first_words(self) -> &'static str {
        match self {
            Self::CardRetryRewritesTheWords => READ_AND_REFUSED_WORDS,
            Self::CardRetryDropsLinksAndAnOffer => REVIEWS_WORDS,
            Self::CardRetryCardOpensByItself => HELP_SITE_WORDS,
            _ => REFUSED_WORDS,
        }
    }

    /// Whether the first attempt reads a page before it answers, and with which command.
    fn first_read(self) -> Option<&'static str> {
        match self {
            Self::AfterARead => Some(READ_COMMAND),
            Self::NoCardForARefusedPage
            | Self::ACardForARefusedPage
            | Self::CardRetryFails
            | Self::CardRetryBringsNoCard
            | Self::CardRetryWritesAFile => Some(REFUSED_READ_COMMAND),
            Self::RefusedEarlyInALongRead => Some(LONG_READ_COMMAND),
            Self::CardRetryRewritesTheWords => Some(TWO_PAGE_READ_COMMAND),
            Self::CardRetryDropsLinksAndAnOffer => Some(REVIEWS_READ_COMMAND),
            Self::CardRetryCardOpensByItself => Some(HELP_SITE_READ_COMMAND),
            _ => None,
        }
    }

    /// The page the stand-in turn finds, as its reader or its search would, by its site and path:
    /// what goes into the turn's record of the addresses it was given before the turn answers.
    fn found(self) -> Option<&'static str> {
        match self {
            // The answer read the league's text-only page.
            Self::TheOnlyCard | Self::ACardLeft => Some(RESULTS_SITE_PATH),
            // A search found the shop's own page, which the reader of the cases that read it
            // was then refused by its robots.txt.
            Self::AWaitingCard
            | Self::NoCardForARefusedPage
            | Self::ACardForARefusedPage
            | Self::CardRetryFails
            | Self::CardRetryBringsNoCard
            | Self::RefusedEarlyInALongRead
            | Self::CardRetryRewritesTheWords
            | Self::CardRetryWritesAFile => Some(POLICY_SITE_PATH),
            // A search found the review pages.
            Self::CardRetryDropsLinksAndAnOffer => Some(REVIEW_SITE_PATH),
            // A search found the help site's returns page.
            Self::CardRetryCardOpensByItself => Some(HELP_SITE_PATH),
            // Its reader was refused a page no search found, or it found nothing.
            Self::RefusedTwice | Self::AfterARead | Self::AMadeUpPage => None,
        }
    }

    /// The provider request the retry sends: after the first answer, which follows a read for
    /// the case that reads first.
    fn retry_index(self) -> usize {
        if self.first_read().is_some() { 2 } else { 1 }
    }

    /// The person's message.
    fn request(self) -> &'static str {
        match self {
            Self::TheOnlyCard | Self::ACardLeft | Self::AMadeUpPage => {
                "Who won the team's game last night, and what was the final score?"
            }
            Self::AWaitingCard
            | Self::NoCardForARefusedPage
            | Self::ACardForARefusedPage
            | Self::CardRetryFails
            | Self::CardRetryBringsNoCard
            | Self::RefusedEarlyInALongRead
            | Self::CardRetryRewritesTheWords
            | Self::CardRetryWritesAFile => POLICY_REQUEST,
            Self::RefusedTwice => HOTEL_REQUEST,
            Self::AfterARead => PRICE_REQUEST,
            Self::CardRetryDropsLinksAndAnOffer => REVIEWS_REQUEST,
            Self::CardRetryCardOpensByItself => NAMED_SHOP_REQUEST,
        }
    }

    fn payload(self) -> Value {
        let mut payload = json!({
            "prompt_text":self.request(),
            "metadata":{"execution_mode":"apply","agentRoutingPreflight":{},"runtimeExpectations":{
                "workspaceFileChanges":false,"commandExecution":false,"genericMcpToolExecution":false
            }}
        });
        // A chat of one person, as the controller leases its turn: the history ends with the
        // message, and it is what a card may name for Studio to open it by itself.
        if matches!(
            self,
            Self::AWaitingCard | Self::RefusedTwice | Self::AfterARead | Self::ACardForARefusedPage
        ) || self.misses_a_card()
        {
            payload["conversation_history"] = json!([{"role":"user","content":self.request()}]);
            payload["metadata"]["groupParticipation"] = json!({
                "decision":"respond","reason":"single_human_conversation",
                "participantCount":1,"enforcedBy":"runtime-controller"
            });
        }
        payload
    }

    /// The retry's answer, told why the first one's card was refused. The stand-in model writes
    /// words that stand alone only when its request says its card may be refused too
    /// (`stand_alone`): otherwise it points at the card again, as the hotel's retry did.
    fn retry_answer(self, stand_alone: bool) -> Option<Value> {
        let answer = |summary: &str, task: &str| {
            json!({
                "summary":summary,"code":"","suggestions":[],"files":[],
                "actions":[{"type":"request_browser","task":task}],
            })
        };
        match self {
            // It hands over the page it read by its address.
            Self::TheOnlyCard | Self::AMadeUpPage => Some(answer("", NAMES_ITS_PAGE)),
            Self::ACardLeft => None,
            Self::AWaitingCard => Some(answer(POLICY_WORDS, POLICY_PAGE)),
            Self::RefusedTwice if stand_alone => Some(answer(HOTEL_WORDS, HOTEL_NO_PAGE)),
            Self::RefusedTwice => Some(answer(HOTEL_OPENED, HOTEL_NO_PAGE)),
            Self::AfterARead => Some(answer(PRICE_WORDS, PRICE_HOME_PAGE)),
            // Its words as they were, and the card it left out.
            Self::NoCardForARefusedPage | Self::RefusedEarlyInALongRead => {
                Some(answer(REFUSED_WORDS, RETURNS_CARD))
            }
            // The provider fails it.
            Self::ACardForARefusedPage | Self::CardRetryFails => None,
            Self::CardRetryBringsNoCard => Some(json!({
                "summary":WORDS_WITHOUT_A_CARD,"code":"","suggestions":[],"files":[],"actions":[],
            })),
            // Its card, beside words of its own.
            Self::CardRetryRewritesTheWords => {
                Some(answer(READ_AND_REFUSED_REWRITTEN, RETURNS_CARD))
            }
            Self::CardRetryDropsLinksAndAnOffer => Some(answer(REVIEWS_REWRITTEN, REVIEW_CARD)),
            // Its card names the shop's site the message gave, not the refused page's.
            Self::CardRetryCardOpensByItself => Some(answer(HELP_SITE_REWRITTEN, NAMED_SHOP_CARD)),
            // Its card, words of its own and a file it writes.
            Self::CardRetryWritesAFile => {
                let mut written = answer(REFUSED_REWRITTEN, RETURNS_CARD);
                written["files"] = json!([{
                    "path":RETRY_NOTE,"workspacePath":RETRY_NOTE,
                    "change":{"type":"created"},"content":"Returns: see the shop's returns page.\n",
                }]);
                Some(written)
            }
        }
    }

    /// The cards the person gets, by their tasks.
    fn cards(self) -> Vec<String> {
        match self {
            Self::TheOnlyCard | Self::ACardLeft => vec![NAMES_ITS_PAGE.to_string()],
            Self::AMadeUpPage => vec![NAMES_THE_HOME_PAGE.to_string()],
            Self::AWaitingCard => vec![POLICY_PAGE.to_string()],
            Self::RefusedTwice => Vec::new(),
            Self::AfterARead => vec![PRICE_HOME_PAGE.to_string()],
            Self::NoCardForARefusedPage
            | Self::ACardForARefusedPage
            | Self::RefusedEarlyInALongRead
            | Self::CardRetryRewritesTheWords
            | Self::CardRetryWritesAFile => vec![RETURNS_CARD.to_string()],
            Self::CardRetryFails | Self::CardRetryBringsNoCard => Vec::new(),
            Self::CardRetryDropsLinksAndAnOffer => vec![REVIEW_CARD.to_string()],
            Self::CardRetryCardOpensByItself => vec![NAMED_SHOP_CARD.to_string()],
        }
    }

    fn first_answer(self) -> Value {
        if self.misses_a_card() || self == Self::ACardForARefusedPage {
            let actions = if self == Self::ACardForARefusedPage {
                json!([{"type":"request_browser","task":RETURNS_CARD}])
            } else {
                json!([])
            };
            let code = if self == Self::CardRetryDropsLinksAndAnOffer {
                REVIEWS_SNIPPET
            } else {
                ""
            };
            return json!({
                "summary":self.first_words(),"code":code,"suggestions":[],"files":[],
                "actions":actions,
            });
        }
        let no_page = match self {
            Self::TheOnlyCard | Self::ACardLeft | Self::AMadeUpPage => NAMES_NO_PAGE,
            Self::AWaitingCard => POLICY_NO_PAGE,
            Self::RefusedTwice => HOTEL_NO_PAGE,
            Self::AfterARead => PRICE_NO_PAGE,
            _ => unreachable!(),
        };
        let mut actions = vec![json!({
            "type":"request_browser","task":no_page,
            "browserLocation":"auto","continueBuilding":null
        })];
        if self == Self::ACardLeft {
            actions.push(json!({"type":"request_browser","task":NAMES_ITS_PAGE}));
        }
        let (summary, files) = match self {
            Self::TheOnlyCard | Self::ACardLeft | Self::AMadeUpPage => (
                format!(
                    "I couldn't verify the result from the league's text-only score page. {FIRST_LINE}"
                ),
                json!([{"change":"read","path":RESULTS_PAGE}]),
            ),
            Self::AWaitingCard => (
                "I'll check the shop's return information for your order.".to_string(),
                json!([]),
            ),
            Self::RefusedTwice => (HOTEL_OPENED.to_string(), json!([])),
            Self::AfterARead => (PRICE_HAND_OVER.to_string(), json!([])),
            _ => unreachable!(),
        };
        json!({
            "summary":summary,"code":"","suggestions":[],
            "files":files,
            "actions":actions,
        })
    }
}

#[test]
fn a_turn_whose_only_card_is_refused_runs_once_more_and_posts_the_retrys_card_via_proxy()
-> Result<()> {
    run_isolated(Case::TheOnlyCard)
}

#[test]
fn a_turn_with_a_card_left_posts_it_and_never_the_refused_one_via_proxy() -> Result<()> {
    run_isolated(Case::ACardLeft)
}

#[test]
fn a_retrys_card_that_waits_for_the_person_shows_the_retrys_words_above_it_via_proxy() -> Result<()>
{
    run_isolated(Case::AWaitingCard)
}

#[test]
fn a_retry_whose_card_is_refused_too_ends_in_its_words_alone_via_proxy() -> Result<()> {
    run_isolated(Case::RefusedTwice)
}

#[test]
fn a_refused_cards_retry_adds_no_search_and_no_read_via_proxy() -> Result<()> {
    run_isolated(Case::AfterARead)
}

#[test]
fn a_page_its_reader_was_refused_that_the_answer_links_gets_its_waiting_card_via_proxy()
-> Result<()> {
    run_isolated(Case::NoCardForARefusedPage)
}

#[test]
fn an_answer_with_the_card_for_a_page_its_reader_was_refused_is_untouched_via_proxy() -> Result<()>
{
    run_isolated(Case::ACardForARefusedPage)
}

#[test]
fn a_failed_retry_for_a_missing_card_leaves_the_first_answer_via_proxy() -> Result<()> {
    run_isolated(Case::CardRetryFails)
}

#[test]
fn a_retry_that_brings_no_card_leaves_the_first_answer_via_proxy() -> Result<()> {
    run_isolated(Case::CardRetryBringsNoCard)
}

#[test]
fn a_page_refused_early_in_a_long_read_gets_its_waiting_card_via_proxy() -> Result<()> {
    run_isolated(Case::RefusedEarlyInALongRead)
}

#[test]
fn a_retrys_card_naming_a_page_nothing_gave_names_its_home_page_via_proxy() -> Result<()> {
    run_isolated(Case::AMadeUpPage)
}

#[test]
fn a_card_retry_that_rewrites_the_words_posts_only_its_card_under_the_first_words_via_proxy()
-> Result<()> {
    run_isolated(Case::CardRetryRewritesTheWords)
}

#[test]
fn a_card_retry_that_drops_links_and_an_offer_keeps_every_link_the_offer_and_the_list_via_proxy()
-> Result<()> {
    run_isolated(Case::CardRetryDropsLinksAndAnOffer)
}

#[test]
fn a_card_retry_whose_card_opens_by_itself_keeps_the_first_words_above_it_via_proxy() -> Result<()>
{
    run_isolated(Case::CardRetryCardOpensByItself)
}

#[test]
fn a_card_retry_that_writes_a_file_keeps_the_first_words_via_proxy() -> Result<()> {
    run_isolated(Case::CardRetryWritesAFile)
}

/// Keeps a page the stand-in turn found in the turn's record of the addresses it was given, as
/// `instafy web read` and `instafy web search` do: its fingerprint, the first 32 hex digits of the
/// SHA-256 of its site and path, in a file of the folder the runtime names for the turn.
fn record_what_the_turn_found(site_path: &str) {
    use sha2::Digest;
    let dir = std::env::var("INSTAFY_TURN_GIVEN_DIR")
        .expect("the turn's record of the addresses it was given");
    let key: String = sha2::Sha256::digest(site_path.as_bytes())
        .iter()
        .take(16)
        .map(|byte| format!("{byte:02x}"))
        .collect();
    fs::write(
        std::path::Path::new(&dir).join("read-stand-in.json"),
        json!({ "version": 1, "addresses": [key] }).to_string(),
    )
    .expect("a page the turn found, in its record");
}

fn run_isolated(case: Case) -> Result<()> {
    if std::env::var(CHILD).as_deref() != Ok("1") {
        return run_isolated_fixture(CHILD, case.test_name(), "refused-card");
    }

    const STACK: usize = 32 * 1024 * 1024;
    std::thread::Builder::new()
        .name("refused-card-proxy".to_string())
        .stack_size(STACK)
        .spawn(move || {
            tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .worker_threads(2)
                .thread_stack_size(STACK)
                .build()?
                .block_on(run_case(case))
        })?
        .join()
        .map_err(|_| anyhow::anyhow!("refused-card fixture panicked"))?
}

struct Provider {
    case: Case,
    requests: StdMutex<Vec<Value>>,
    /// The reply being written, as the person's chat shows it, and what it showed as the
    /// retry's request reached the model.
    draft: tokio::sync::watch::Receiver<ReplyDraft>,
    draft_as_the_retry_began: StdMutex<Option<ReplyDraft>>,
}

fn response(item: Value) -> axum::response::Response {
    Json(json!({
        "id":format!("resp_{}", Uuid::new_v4()),"object":"response","status":"completed",
        "model":"gpt-5.5","output":[item],
        "usage":{"input_tokens":42,"output_tokens":12,"total_tokens":54}
    }))
    .into_response()
}

fn final_answer(answer: &Value) -> Value {
    json!({
        "id":format!("msg_{}", Uuid::new_v4()),"type":"message","role":"assistant",
        "status":"completed","phase":"final_answer",
        "content":[{"type":"output_text","text":answer.to_string()}]
    })
}

async fn provider_request(
    State(state): State<Arc<Provider>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> axum::response::Response {
    assert_eq!(
        headers.get("authorization").and_then(|v| v.to_str().ok()),
        Some(format!("Bearer {PROVIDER_KEY}").as_str())
    );
    let stand_alone = body["input"].to_string().contains(STAND_ALONE);
    let index = {
        let mut requests = state.requests.lock().unwrap();
        requests.push(body);
        requests.len() - 1
    };
    if index == state.case.retry_index() {
        *state.draft_as_the_retry_began.lock().unwrap() = Some(state.draft.borrow().clone());
    }
    if index == 0
        && let Some(found) = state.case.found()
    {
        record_what_the_turn_found(found);
    }
    match (state.case, index) {
        // The first attempt reads first: the command stands in for the reader.
        (case, 0) if case.first_read().is_some() => response(json!({
            "id":"tool_first_read","type":"function_call","name":"exec_command",
            "call_id":"call_first_read","status":"completed",
            "arguments":json!({"cmd":case.first_read().unwrap(),"max_output_tokens":256}).to_string()
        })),
        (case, 1) if case.first_read().is_some() => response(final_answer(&case.first_answer())),
        (case, 0) => response(final_answer(&case.first_answer())),
        // The retry, and any request after it, fails at the provider.
        (Case::CardRetryFails, index) if index >= Case::CardRetryFails.retry_index() => (
            axum::http::StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({"error":{"message":"the provider failed","type":"server_error"}})),
        )
            .into_response(),
        (case, index)
            if index == case.retry_index() && case.retry_answer(stand_alone).is_some() =>
        {
            response(final_answer(&case.retry_answer(stand_alone).unwrap()))
        }
        (case, _) => panic!("unexpected extra provider request {index} for {case:?}"),
    }
}

async fn run_case(case: Case) -> Result<()> {
    let _env = env_guard().await;
    let workspace_root = TempDir::new()?;
    let runtime_home = TempDir::new()?;
    let project_id = Uuid::new_v4();
    let workspace = workspace_root.path().join(project_id.to_string());
    fs::create_dir_all(&workspace)?;
    let auth_path = runtime_home.path().join("auth.json");
    fs::write(
        &auth_path,
        json!({"OPENAI_API_KEY":"inert-refused-card-runtime-key"}).to_string(),
    )?;
    let mut settings = Vec::new();
    for (key, value) in [
        ("PROXY_REQUIRE_CONTROLLER_AUTH", "false"),
        ("PROXY_REQUIRE_CREDENTIAL_CLAIM", "false"),
        ("OPENAI_API_KEY", "inert-refused-card-runtime-key"),
        ("CODEX_API_KEY", "inert-refused-card-runtime-key"),
        ("CODEX_MODEL", "gpt-5.5"),
        ("CODEX_MODEL_PROVIDER", "openai"),
        ("CODEX_DISABLED", "false"),
        ("CODEX_SANDBOX_MODE", "workspace-write"),
        ("CODEX_ENABLE_WEB_SEARCH", "false"),
        ("CODEX_RUNTIME_REASONING_EFFORT", "low"),
        ("CODEX_RUN_TIMEOUT_SECONDS", "45"),
    ] {
        settings.push(EnvGuard::set(key, value));
    }
    settings.push(EnvGuard::set(
        "CODEX_HOME",
        runtime_home.path().to_string_lossy(),
    ));
    settings.push(EnvGuard::set(
        "CODEX_AUTH_PATH",
        auth_path.to_string_lossy(),
    ));

    let (draft_sender, draft) = tokio::sync::watch::channel(ReplyDraft::default());
    let state = Arc::new(Provider {
        case,
        requests: StdMutex::new(Vec::new()),
        draft,
        draft_as_the_retry_began: StdMutex::new(None),
    });
    let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
    let upstream = listener.local_addr()?;
    let app = Router::new()
        .route("/backend-api/codex/responses", post(provider_request))
        .with_state(state.clone());
    let (stub_shutdown, stub_rx) = oneshot::channel();
    let stub_task = tokio::spawn(async move {
        axum::serve(listener, app)
            .with_graceful_shutdown(async {
                let _ = stub_rx.await;
            })
            .await
    });
    let stub_guard = ChildGuard::new(stub_shutdown);
    let port = reserve_port()?;
    let proxy_address = SocketAddr::from(([127, 0, 0, 1], port));
    let credentials = auth::Credentials::ApiKey {
        key: PROVIDER_KEY.to_string(),
        endpoint: Some(format!("http://{upstream}/backend-api/codex/responses")),
        default_model: Some("gpt-5.5".to_string()),
    };
    let (proxy_shutdown, proxy_rx) = oneshot::channel();
    let proxy_task = tokio::spawn(proxy::run_proxy_with_shutdown(
        proxy_address,
        Some(credentials),
        async {
            let _ = proxy_rx.await;
        },
    ));
    let proxy_guard = ChildGuard::new(proxy_shutdown);
    wait_for_port(port).await?;
    settings.push(EnvGuard::set(
        "OPENAI_BASE_URL",
        format!("http://{proxy_address}/v1"),
    ));

    let processor = JobProcessor::new(Arc::new(Config {
        controller_base_url: Url::parse("http://127.0.0.1:9")?,
        controller_jwks_url: Url::parse("http://127.0.0.1:9/.well-known/jwks.json")?,
        project_id,
        runtime_id: None,
        runtime_lease_id: None,
        provider: "test-runtime".to_string(),
        runtime_version: "test".to_string(),
        capabilities: json!({}),
        metadata: json!({}),
        lease_scope: None,
        workspace_manifest: None,
        tenant_projects: Vec::new(),
        parent_lease_id: None,
        poll_interval: Duration::from_millis(10),
        lease_wait: Duration::ZERO,
        lease_max_jobs: 1,
        lease_seconds: 30,
        heartbeat_seconds: 30,
        workspace_root: workspace_root.path().to_path_buf(),
        project_workspace_override: None,
        strict_mode: false,
        dev_isolation_mode: false,
        display_name: None,
        origin: None,
        codex_bin: None,
        require_codex_bin: false,
        runtime_access_token: None,
        parent_dispositions_runtime_on_shutdown: false,
    }));
    let job = LeaseJob {
        id: Uuid::new_v4(),
        intent: Some("feature".to_string()),
        project_id: Some(project_id),
        run_id: Some(Uuid::new_v4()),
        // A chat's message keeps its thread, which its first attempt starts.
        conversation_id: case.first_read().is_some().then(Uuid::new_v4),
        session_id: None,
        credential_id: None,
        payload: case.payload(),
        proxy: None,
        controller_token: None,
        controller_token_scopes: None,
        controller_token_expires_at: None,
        workspace_token: None,
        workspace_token_scopes: None,
        workspace_token_expires_at: None,
        lease_attempts: 1,
        grants: Vec::new(),
        grant_token: None,
        engine: None,
        claude_code_login_id: None,
    };
    let (sender, mut messages) = tokio::sync::mpsc::unbounded_channel();
    let execution = tokio::time::timeout(
        Duration::from_secs(90),
        processor.run_apply_job(
            &registration_for_live(Uuid::new_v4()),
            &job,
            true,
            Some(JobProgress {
                sender,
                status: Arc::new(AtomicBool::new(true)),
                reply_draft: Some(draft_sender),
            }),
            None,
            None,
        ),
    )
    .await
    .context("refused-card job timed out")?
    .context("refused-card job failed")?;

    let mut streamed = Vec::new();
    while let Ok(message) = messages.try_recv() {
        streamed.push(message);
    }
    let retries: Vec<(Value, Value)> = streamed
        .iter()
        .filter_map(|message| message.metadata.as_ref())
        .filter(|metadata| metadata.get("kind").and_then(Value::as_str) == Some("codex_retry"))
        .map(|metadata| {
            (
                metadata["reason"].clone(),
                metadata["activity"]["live"].clone(),
            )
        })
        .collect();
    let retry_lines: Vec<&str> = streamed
        .iter()
        .filter(|message| {
            message
                .metadata
                .as_ref()
                .and_then(|metadata| metadata.get("kind"))
                .and_then(Value::as_str)
                == Some("codex_retry")
        })
        .map(|message| message.content.as_str())
        .collect();
    // Every card the turn posted, settled or streamed with its answer, by its task.
    let posted_cards: Vec<&runtime_agent::jobs::JobMessage> = execution
        .final_messages
        .iter()
        .chain(&streamed)
        .filter(|message| message.message_type.as_deref() == Some("action_request"))
        .collect();
    let cards: Vec<String> = posted_cards
        .iter()
        .filter_map(|message| {
            message
                .metadata
                .as_ref()?
                .pointer("/details/browserRequest/task")?
                .as_str()
                .map(str::to_string)
        })
        .collect();
    let requests = state.requests.lock().unwrap().clone();
    // The first answer's words were written for a card that never came: they are gone from the
    // reply being written as the retry begins, not left there until the retry's words come. An
    // answer that only left out a page's card is a true account: its words stay.
    if !matches!(case, Case::ACardLeft | Case::ACardForARefusedPage) {
        let shown = state
            .draft_as_the_retry_began
            .lock()
            .unwrap()
            .clone()
            .context("the retry's request reached the model")?;
        assert!(shown.segment > 0, "the first answer was drafted: {shown:?}");
        let kept = if case.misses_a_card() {
            case.first_words()
        } else {
            ""
        };
        assert_eq!(shown.text, kept, "{shown:?}");
    }
    // The retry that adds a card drafts nothing: the first answer's words are what the person
    // reads until the turn's message replaces them, and never the retry's own.
    if case.misses_a_card() {
        let shown = state.draft.borrow().clone();
        assert_eq!(shown.text, case.first_words(), "{shown:?}");
    }
    match case {
        Case::AWaitingCard | Case::RefusedTwice => {
            assert_eq!(
                retries,
                vec![(json!("refused_browser_card"), json!("Working"))]
            );
            assert_eq!(requests.len(), 2, "the first answer, then the retry's");
            let retry_input = requests[1]["input"].to_string();
            assert!(
                retry_input.contains(STAND_ALONE),
                "retry input: {retry_input}"
            );
            // Its first answer looked nothing up, and its words were all for the refused card
            // ("I'll check the shop's return information for your order."): the retry is never
            // told to keep them, and writes nothing of a check still to come.
            assert!(
                retry_input.contains(NO_CHECK_TO_COME),
                "retry input: {retry_input}"
            );
            for kept in [KEEPS_WHAT_IT_FOUND, KEEPS_THE_WORDS] {
                assert!(!retry_input.contains(kept), "{kept}: {retry_input}");
            }
            // Its first attempt answered at once and looked nothing up: the retry keeps the shell
            // to read or find the page its card names.
            let tools = requests[1]["tools"].to_string();
            assert!(tools.contains("\"exec_command\""), "{tools}");
            // What the retry found is the reply: above the card that waits for the person, or
            // alone when its card was refused too. Never the first answer's words.
            let words = if case == Case::AWaitingCard {
                POLICY_WORDS
            } else {
                HOTEL_WORDS
            };
            // Told its card may be refused too, the retry's words stand alone: never the line
            // that a browser check was opened, which the stand-in model writes again untold.
            assert_eq!(execution.summary, words);
        }
        Case::TheOnlyCard | Case::AMadeUpPage => {
            // Nothing failed that the person saw: the line reads "Working…".
            assert_eq!(
                retries,
                vec![(json!("refused_browser_card"), json!("Working"))]
            );
            assert_eq!(requests.len(), 2, "the first answer, then the retry's");
            // The retry was told why its card was refused, and what to name instead. Its first
            // attempt answered at once and looked nothing up, so it is told to find the page
            // first, and keeps the shell to read it.
            let retry_input = requests[1]["input"].to_string();
            assert!(
                retry_input.contains("`request_browser` card was refused for what its task says. Fix the card:")
                    && retry_input.contains("For a page whose address you would only guess, such as a site's search page, name that site's home page.")
                    && retry_input.contains("This turn read and searched nothing yet: find the page first"),
                "retry input: {retry_input}"
            );
            assert!(
                !retry_input.contains("searches and reads are done"),
                "retry input: {retry_input}"
            );
            // Nor is it told to keep the first answer's words, all written for that card.
            assert!(
                retry_input.contains(NO_CHECK_TO_COME),
                "retry input: {retry_input}"
            );
            for kept in [KEEPS_WHAT_IT_FOUND, KEEPS_THE_WORDS] {
                assert!(!retry_input.contains(kept), "{kept}: {retry_input}");
            }
            let tools = requests[1]["tools"].to_string();
            assert!(tools.contains("\"exec_command\""), "{tools}");
            // The person reads none of the first answer's words for a card that never came.
            let said: Vec<&str> = std::iter::once(execution.summary.as_str())
                .chain(execution.final_messages.iter().map(|m| m.content.as_str()))
                .collect();
            assert!(
                said.iter().all(|words| !words.contains(FIRST_LINE)),
                "{said:?}"
            );
        }
        Case::ACardLeft => {
            assert!(retries.is_empty(), "{retries:?}");
            assert_eq!(requests.len(), 1, "one answer, not run again");
        }
        Case::AfterARead => {
            assert_eq!(
                retries,
                vec![(json!("refused_browser_card"), json!("Working"))]
            );
            // The line names the rule the card broke and what the retry names instead.
            assert_eq!(
                retry_lines,
                [
                    "Retrying: the browser card named no page by its address. The retry names each page it opens, or the site's home page for an address it would only guess."
                ]
            );
            assert_eq!(
                requests.len(),
                3,
                "the read, the first answer, then the retry's"
            );
            let retry = &requests[2];
            let retry_input = retry["input"].to_string();
            // The first attempt's own thread: what it read is in the retry's input.
            assert!(
                retry_input.contains(READ_OUTPUT),
                "retry input: {retry_input}"
            );
            for words in [
                "- It named no page it opens.",
                "name that site's home page",
                "This turn's searches and reads are done: do not search or read any page again.",
                // It keeps what the first answer found and couldn't read, writes nothing of a
                // check still to come, each page it didn't read goes by its own title, and an
                // address refused as not given is "not opened", never unreadable.
                KEEPS_WHAT_IT_FOUND,
                NO_CHECK_TO_COME,
                "Name each page you didn't read by its own title, with its link if you were given it: never another page's title, and never \\\"not read\\\" as a link's words.",
                "An address the reader refused as not given was never opened: call it \\\"not opened\\\", never unreadable.",
            ] {
                assert!(retry_input.contains(words), "{words}: {retry_input}");
            }
            for gone in [
                "Say in a few plain words what you couldn't read",
                // Kept with all but a hand-over or "queued", a promise to check stood too.
                KEEPS_THE_WORDS,
            ] {
                assert!(!retry_input.contains(gone), "{gone}: {retry_input}");
            }
            // It has no shell and no web search: it can't read or search again.
            let tools = retry["tools"].to_string();
            for tool in ["\"exec_command\"", "\"exec\"", "\"shell\"", "web_search"] {
                assert!(!tools.contains(tool), "{tool}: {tools}");
            }
            // The one read in its input is the first attempt's.
            let outputs = retry["input"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|item| item["type"] == "function_call_output")
                .count();
            assert_eq!(outputs, 1, "retry input: {retry_input}");
            assert_eq!(execution.summary, PRICE_WORDS);
        }
        Case::NoCardForARefusedPage => {
            // Unbilled as any retry, with the line of a turn still at work.
            assert_eq!(
                retries,
                vec![(
                    json!("no_card_for_a_page_it_couldnt_read"),
                    json!("Working")
                )]
            );
            assert_eq!(retry_lines, [NO_CARD_LINE]);
            assert_eq!(
                requests.len(),
                3,
                "the read, the first answer, then the retry's"
            );
            let retry = &requests[2];
            let retry_input = retry["input"].to_string();
            for words in [
                "Add only that card: it names the page by the address your answer links and what to do there.",
                "This turn's searches and reads are done: do not search or read any page again.",
                "Your previous answer's words are posted as they were, above the card: copy them unchanged as your `summary`.",
            ] {
                assert!(retry_input.contains(words), "{words}: {retry_input}");
            }
            // Nothing in it asks for words of the retry's own.
            for gone in [
                "Never say how the reader was stopped",
                "make them stand alone",
                "Include a concrete `summary`",
            ] {
                assert!(!retry_input.contains(gone), "{gone}: {retry_input}");
            }
            // It runs on the first attempt's own thread, which holds its one read, with no
            // shell and no web search: it can't read or search again.
            let tools = retry["tools"].to_string();
            for tool in ["\"exec_command\"", "\"exec\"", "\"shell\"", "web_search"] {
                assert!(!tools.contains(tool), "{tool}: {tools}");
            }
            let outputs = retry["input"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|item| item["type"] == "function_call_output")
                .count();
            assert_eq!(outputs, 1, "retry input: {retry_input}");
            // Unbilled: a turn is charged from the first run log that ends its turn
            // (runtime-controller `extract_turn_usage_from_artifacts`), and that is the first
            // attempt's, which holds its read. The retry's own run log comes after it.
            let run_logs: Vec<&Value> = execution
                .artifacts
                .iter()
                .filter(|artifact| artifact["kind"] == "codex/run-log")
                .collect();
            assert_eq!(run_logs.len(), 2, "one run log per attempt");
            assert_eq!(run_logs[0]["metadata"]["attempt"], 1);
            let charged = run_logs[0]["events"].to_string();
            assert!(
                charged.contains("turn.completed") && charged.contains("instafy web read"),
                "{charged}"
            );
            // Its words, above the one card, which waits for the person's press.
            assert_eq!(execution.summary, REFUSED_WORDS);
        }
        Case::ACardForARefusedPage => {
            assert!(retries.is_empty(), "{retries:?}");
            assert_eq!(requests.len(), 2, "the read and one answer, not run again");
            assert_eq!(execution.summary, REFUSED_WORDS);
        }
        // The retry ran, asked only for the card, and brought none: the first answer, a true
        // account, is the turn's, with no card, as with no retry, and its charge still comes from
        // the first attempt's run log.
        Case::CardRetryFails | Case::CardRetryBringsNoCard => {
            assert_eq!(
                retries,
                vec![(
                    json!("no_card_for_a_page_it_couldnt_read"),
                    json!("Working")
                )]
            );
            assert_eq!(retry_lines, [NO_CARD_LINE]);
            assert!(
                requests.len() >= 3,
                "the read, the first answer, then the retry's"
            );
            assert_eq!(execution.summary, REFUSED_WORDS);
            let run_logs: Vec<&Value> = execution
                .artifacts
                .iter()
                .filter(|artifact| artifact["kind"] == "codex/run-log")
                .collect();
            assert_eq!(run_logs[0]["metadata"]["attempt"], 1);
            let charged = run_logs[0]["events"].to_string();
            assert!(
                charged.contains("turn.completed") && charged.contains("instafy web read"),
                "{charged}"
            );
        }
        // The retry brought its card beside words of its own: only the card is posted, under the
        // first answer's words, code and links as they were, unbilled as any retry. So it is when
        // its card opens by itself, and when a file changed while it ran.
        Case::CardRetryRewritesTheWords
        | Case::CardRetryDropsLinksAndAnOffer
        | Case::CardRetryCardOpensByItself
        | Case::CardRetryWritesAFile => {
            assert_eq!(
                retries,
                vec![(
                    json!("no_card_for_a_page_it_couldnt_read"),
                    json!("Working")
                )]
            );
            assert_eq!(retry_lines, [NO_CARD_LINE]);
            assert_eq!(
                requests.len(),
                3,
                "the read, the first answer, then the retry's"
            );
            assert_eq!(execution.summary, case.first_words());
            let said: Vec<&str> = std::iter::once(execution.summary.as_str())
                .chain(execution.final_messages.iter().map(|m| m.content.as_str()))
                .chain(streamed.iter().map(|m| m.content.as_str()))
                .collect();
            for rewritten in [
                READ_AND_REFUSED_REWRITTEN,
                REVIEWS_REWRITTEN,
                HELP_SITE_REWRITTEN,
                REFUSED_REWRITTEN,
            ] {
                assert!(
                    said.iter().all(|words| !words.contains(rewritten)),
                    "{said:?}"
                );
            }
            // The file was written: the retry did work of its own, and still only its card joins
            // the first answer.
            if case == Case::CardRetryWritesAFile {
                assert!(workspace.join(RETRY_NOTE).is_file(), "the retry's file");
            }
            // The first answer's list stays, and is never the retry's.
            let snippets: Vec<&Value> = execution
                .artifacts
                .iter()
                .filter(|artifact| artifact["kind"] == "apply/files")
                .map(|artifact| &artifact["metadata"]["snippet"])
                .collect();
            let snippet = if case == Case::CardRetryDropsLinksAndAnOffer {
                json!(REVIEWS_SNIPPET)
            } else {
                Value::Null
            };
            assert_eq!(snippets, [&snippet]);
            let kept: Vec<&Value> = execution
                .artifacts
                .iter()
                .filter(|artifact| artifact["kind"] == "codex/final-message-kept-from-attempt")
                .map(|artifact| &artifact["metadata"]["reason"])
                .collect();
            assert_eq!(kept, [&json!("card_retry_with_card")]);
            let run_logs: Vec<&Value> = execution
                .artifacts
                .iter()
                .filter(|artifact| artifact["kind"] == "codex/run-log")
                .collect();
            assert_eq!(run_logs[0]["metadata"]["attempt"], 1);
            let charged = run_logs[0]["events"].to_string();
            assert!(
                charged.contains("turn.completed") && charged.contains("instafy web read"),
                "{charged}"
            );
        }
        // The stop came first, outside what the turn's events keep of the read's output: the
        // retry still runs for the card, which waits for the person's press.
        Case::RefusedEarlyInALongRead => {
            assert_eq!(
                retries,
                vec![(
                    json!("no_card_for_a_page_it_couldnt_read"),
                    json!("Working")
                )]
            );
            assert_eq!(
                requests.len(),
                3,
                "the read, the first answer, then the retry's"
            );
            assert_eq!(execution.summary, REFUSED_WORDS);
        }
    }
    // A card for a page the reader was refused waits for the person's press.
    if matches!(
        case,
        Case::NoCardForARefusedPage
            | Case::ACardForARefusedPage
            | Case::RefusedEarlyInALongRead
            | Case::CardRetryRewritesTheWords
            | Case::CardRetryDropsLinksAndAnOffer
            | Case::CardRetryWritesAFile
    ) {
        assert_eq!(posted_cards.len(), 1, "one card");
        assert_eq!(
            posted_cards[0]
                .metadata
                .as_ref()
                .and_then(|metadata| metadata.pointer("/details/browserRequest/waitsForThePerson")),
            Some(&json!(true))
        );
    }
    // A card for the site the person's message gave, which the reader was never refused: Studio
    // opens it by itself.
    if case == Case::CardRetryCardOpensByItself {
        assert_eq!(posted_cards.len(), 1, "one card");
        assert_ne!(
            posted_cards[0]
                .metadata
                .as_ref()
                .and_then(|metadata| metadata.pointer("/details/browserRequest/waitsForThePerson")),
            Some(&json!(true))
        );
    }
    // A card posted names its page, and a refused one is never posted.
    assert_eq!(cards, case.cards());

    drop(settings);
    drop(proxy_guard);
    drop(stub_guard);
    proxy_task.await??;
    stub_task.await??;
    Ok(())
}
