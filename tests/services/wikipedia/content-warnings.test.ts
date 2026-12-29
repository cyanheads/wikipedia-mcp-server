/**
 * @fileoverview Unit and linear-time tests for English Wikipedia content-warning banner extraction.
 * @module tests/services/wikipedia/content-warnings.test
 */

import { describe, expect, it } from 'vitest';
import {
  CONTENT_WARNING_TYPES,
  extractContentWarnings,
} from '@/services/wikipedia/content-warnings.js';
import { expectLinearGrowth } from '../../helpers/cpu-growth.js';

/** Live-captured `Nikolai Gastello` rev 1382432224 `Multiple issues` wrapper (`&#95;` classes). */
const NIKOLAI_GASTELLO_LEAD_HTML = [
  '<div class="mw-parser-output">',
  '<table class="box-Multiple&#95;issues plainlinks metadata ambox ambox-delete ambox-multiple&#95;issues compact-ambox" role="presentation"><tbody><tr><td class="mbox-image"><div class="mbox-image-div"><span typeof="mw:File"><span><img alt="" src="//thumb.wikimedia.org/a.png" width="40" height="35" /></span></span></div></td><td class="mbox-text"><div class="mbox-text-span"><div class="multiple-issues-text mw-collapsible"><b>This article has multiple issues.</b> Please help <b><a href="/wiki/Special:EditPage/Nikolai_Gastello">improve it</a></b> or discuss these issues on the <b><a href="/wiki/Talk:Nikolai_Gastello">talk page</a></b>. <small><i>(<a href="/wiki/Help:Maintenance_template_removal">Learn how and when to remove these messages</a>)</i></small>',
  '<div class="mw-collapsible-content">',
  '<table class="box-More&#95;citations&#95;needed plainlinks metadata ambox ambox-content ambox-Refimprove" role="presentation"><tbody><tr><td class="mbox-image"><div class="mbox-image-div"><img alt="icon" src="//thumb.wikimedia.org/b.png" /></div></td><td class="mbox-text"><div class="mbox-text-span">This article <b>needs <a href="/wiki/Wikipedia:Verifiability" title="Wikipedia:Verifiability">more citations</a></b>.<span class="hide-when-compact"> Please help <a href="/wiki/Special:EditPage/Nikolai_Gastello">improve this article</a> by adding citations to reliable sources. Unsourced material may be challenged and removed.<br /><small><span class="plainlinks"><i>Find sources:</i>&#160;<a rel="nofollow" class="external text" href="https://www.google.com/search?q=%22Nikolai+Gastello%22">"Nikolai Gastello"</a></span></small></span>  <span class="date-container"><i>(<span class="date">August 2018</span>)</i></span><span class="hide-when-compact"><i> (<small><a href="/wiki/Help:Maintenance_template_removal">Learn how and when to remove this message</a></small>)</i></span></div></td></tr></tbody></table>',
  '<table class="box-Hoax plainlinks metadata ambox ambox-delete ambox-hoax" role="presentation"><tbody><tr><td class="mbox-image"><div class="mbox-image-div"><img alt="" src="//thumb.wikimedia.org/c.png" /></div></td><td class="mbox-text"><div class="mbox-text-span">This article <b>contains material that may constitute a <a href="/wiki/Wikipedia:Do_not_create_hoaxes" title="Wikipedia:Do not create hoaxes">hoax</a></b>.<span class="hide-when-compact"> Please carefully verify any reliably sourced claims and add reliable sources for any uncited claims.</span>  <span class="date-container"><i>(<span class="date">May 2026</span>)</i></span></div></td></tr></tbody></table>',
  '<table class="box-Expand&#95;language plainlinks metadata ambox ambox-notice skin-invert-image" role="presentation"><tbody><tr><td class="mbox-image"><div class="mbox-image-div"><img alt="icon" src="//thumb.wikimedia.org/d.png" /></div></td><td class="mbox-text"><div class="mbox-text-span"><style data-mw-deduplicate="TemplateStyles:r1214851843">.mw-parser-output .hidden-begin{padding:5px}</style><div class="hidden-begin mw-collapsible mw-collapsed"><div class="hidden-title">You can help <b>expand this article with text translated from the corresponding article in Russian</b>. &#32;<i><small>(May 2026)</small></i></div></div></div></td></tr></tbody></table>',
  '</div></div><span class="hide-when-compact"><i> (<small><a href="/wiki/Help:Maintenance_template_removal">Learn how and when to remove this message</a></small>)</i></span></div></td></tr></tbody></table>',
  '<p>Nikolai Frantsevich Gastello was a Soviet aviator.</p>',
  '</div>',
].join('');

/** Live-captured `Time zone` rev 1387827086 section `Update` banner under `<h4>Microsoft Windows</h4>`. */
const TIME_ZONE_SECTION_HTML = [
  '<div class="mw-heading mw-heading3"><h3 id="Operating_systems">Operating systems</h3></div>',
  '<p>Most operating systems support time zones.</p>',
  '<div class="mw-heading mw-heading4"><h4 id="Microsoft_Windows">Microsoft Windows</h4></div>',
  '<style data-mw-deduplicate="TemplateStyles:r1384556748">.mw-parser-output .ambox{margin:0 10%}</style>',
  '<table class="box-Update plainlinks metadata ambox ambox-content ambox-Update" role="presentation"><tbody><tr><td class="mbox-image"><div class="mbox-image-div"><img alt="" src="//thumb.wikimedia.org/u.png" /></div></td><td class="mbox-text"><div class="mbox-text-span">This section needs to be <b>updated</b>.<span class="hide-when-compact"> Please help update this article to reflect recent events or newly available information.</span>  <span class="date-container"><i>(<span class="date">July 2025</span>)</i></span></div></td></tr></tbody></table>',
  '<p>Windows stores time zone settings in the registry.</p>',
].join('');

/** Live-captured `Abdin Bek Taher` rev 1393006695 `ambox-speedy` (`mbox-db`) banner. */
const SPEEDY_DB_HTML = [
  '<table class="plainlinks metadata ambox ambox-speedy mbox-db" role="presentation" style="font-size:95%;"><tbody><tr><td class="mbox-empty-cell"></td><td class="mbox-text"><div class="mbox-text-span">',
  '<b><i>This article  may meet Wikipedia\'s <a href="/wiki/Wikipedia:Speedy_deletion">criteria for speedy deletion</a></i>&#32;as an article about a real person that does not <a href="/wiki/Wikipedia:Credible_claim_of_significance">credibly indicate</a> the importance or significance of the subject.</b>&#32;<i>Note that this criterion applies only to articles about people themselves, not about their books, albums, shows, software, etc.</i>&#32;<b>See <a href="/wiki/Wikipedia:Speedy_deletion#A7">CSD A7</a>.</b>',
  '<span id="delete-reason" style="display:none">%5B%5BWP%3ACSD%23A7%7CA7%5D%5D</span><span id="delete-criterion" style="display:none">A7</span>\n',
  '<p class="verbose">If this article does not meet the criteria for speedy deletion, please remove this notice.</p>\n',
  '<div class="mw-inputbox-centered" style=""><form name="commentbox" action="/w/index.php" method="get"><input type="submit" value="Contest this speedy deletion" /></form></div>\n',
  '<p class="verbose">This article may be deleted at any time.</p>\n',
  '<div class="verbose"><div class="center"><span>Note to page author: you have not edited the article&#160;talk page yet.</span></div></div>\n',
  '<small><span class="sysop-show"><i>Administrators: check links, talk, history, and logs before deletion.</i><br /></span>This page was <a href="https://en.wikipedia.org/w/index.php?title=Abdin_Bek_Taher&amp;diff=cur">last edited</a>  at 01:40, 24 December 2026 (UTC) (<a href="https://en.wikipedia.org/w/index.php?title=Abdin_Bek_Taher&amp;action=purge">0 seconds ago</a>)</small>',
  '</div></td></tr></tbody></table>',
].join('');

/** Live-captured `2026 FIFA crisis` rev 1393049438 `ambox-delete` (`mbox-afd`) banner. */
const AFD_HTML = [
  '<table class="plainlinks metadata ambox ambox-delete mbox-afd" role="presentation"><tbody><tr><td class="mbox-image"><div class="mbox-image-div"><img alt="" src="//thumb.wikimedia.org/w.png" /></div></td><td class="mbox-text"><div class="mbox-text-span">',
  '<b>This article has been nominated for deletion.</b> <span class="hide-when-compact"><br /></span>You are welcome to participate in <b><a href="/wiki/Wikipedia:Articles_for_deletion/2026_FIFA_crisis">the deletion discussion</a></b>, which will decide whether it should be <a href="/wiki/Wikipedia:Deletion_policy">deleted</a>. ',
  '<span class="hide-when-compact">Feel free to improve the article, but do not remove this notice before the discussion is closed.<div class="paragraphbreak" style="margin-top:0.5em"></div><small><span class="plainlinks"><i>Find sources:</i>&#160;<a href="https://www.google.com/search?q=2026+FIFA+crisis">"2026 FIFA crisis"</a></span></small><span id="delete-reason" style="display:none;">AFD</span><span id="delete-criterion" style="display:none;">AFD</span></span>',
  '</div></td></tr></tbody></table>',
].join('');

/** Live-captured `Bongo (antelope)` `ambox-style` Cleanup banner (negative control). */
const STYLE_CLEANUP_HTML = [
  '<table class="box-Cleanup plainlinks metadata ambox ambox-style ambox-Cleanup" role="presentation"><tbody><tr><td class="mbox-text"><div class="mbox-text-span">',
  'This section may <b>require cleanup</b> to meet Wikipedia\'s quality standards. The specific problem is: <b>repeated info about 2 subspecies.</b><span class="hide-when-compact"> Please help improve this section.</span>  <span class="date-container"><i>(<span class="date">May 2026</span>)</i></span>',
  '</div></td></tr></tbody></table>',
].join('');

/** Live-captured `Angst` `ambox-notice` + `ambox-content` pair. */
const NOTICE_AND_CONTENT_HTML = [
  '<table class="box-Expand&#95;language plainlinks metadata ambox ambox-notice skin-invert-image" role="presentation"><tbody><tr><td class="mbox-text"><div class="mbox-text-span">You can help <b>expand this article with text translated from German</b>.</div></td></tr></tbody></table>',
  '<table class="box-More&#95;citations&#95;needed plainlinks metadata ambox ambox-content ambox-Refimprove" role="presentation"><tbody><tr><td class="mbox-text"><div class="mbox-text-span">This article <b>needs more citations</b>.<span class="hide-when-compact"> Please help improve this article.</span>  <span class="date-container"><i>(<span class="date">September 2018</span>)</i></span></div></td></tr></tbody></table>',
].join('');

describe('extractContentWarnings', () => {
  it('exports the four canonical severity classes in priority order', () => {
    expect(CONTENT_WARNING_TYPES).toEqual([
      'ambox-speedy',
      'ambox-delete',
      'ambox-content',
      'ambox-move',
    ]);
  });

  it('unwraps Multiple issues with &#95;-encoded classes, emits qualifying children in order, and excludes ambox-notice', () => {
    expect(extractContentWarnings(NIKOLAI_GASTELLO_LEAD_HTML)).toEqual([
      {
        type: 'ambox-content',
        text: 'This article needs more citations.',
        date: 'August 2018',
      },
      {
        type: 'ambox-delete',
        text: 'This article contains material that may constitute a hoax.',
        date: 'May 2026',
      },
    ]);
  });

  it('attributes section banners to the latest preceding heading (Time zone under <h4>Microsoft Windows</h4>)', () => {
    expect(extractContentWarnings(TIME_ZONE_SECTION_HTML)).toEqual([
      {
        type: 'ambox-content',
        text: 'This section needs to be updated.',
        date: 'July 2025',
        section: 'Microsoft Windows',
      },
    ]);
  });

  it('strips .verbose, .sysop-show, <form>/.mw-inputbox-centered, display:none, and trailing <small> last-edited footer on ambox-speedy mbox-db', () => {
    expect(extractContentWarnings(SPEEDY_DB_HTML)).toEqual([
      {
        type: 'ambox-speedy',
        text: "This article may meet Wikipedia's criteria for speedy deletion as an article about a real person that does not credibly indicate the importance or significance of the subject. Note that this criterion applies only to articles about people themselves, not about their books, albums, shows, software, etc. See CSD A7.",
      },
    ]);
  });

  it('strips .hide-when-compact and Find sources: boilerplate on ambox-delete AfD banners', () => {
    expect(extractContentWarnings(AFD_HTML)).toEqual([
      {
        type: 'ambox-delete',
        text: 'This article has been nominated for deletion. You are welcome to participate in the deletion discussion, which will decide whether it should be deleted.',
      },
    ]);
  });

  it('strips Find sources: boilerplate even when placed outside .hide-when-compact', () => {
    const html = [
      '<table class="plainlinks metadata ambox ambox-delete mbox-afd"><tbody><tr><td class="mbox-text"><div class="mbox-text-span">',
      '<b>This article has been nominated for deletion.</b>',
      '<small><span class="plainlinks"><i>Find sources:</i>&#160;<a href="https://example.com">Google</a></span></small>',
      '</div></td></tr></tbody></table>',
    ].join('');
    expect(extractContentWarnings(html)).toEqual([
      {
        type: 'ambox-delete',
        text: 'This article has been nominated for deletion.',
      },
    ]);
  });

  it('reports ambox-move banners on both <table> and <div> containers', () => {
    const html = [
      '<table class="box-Split plainlinks metadata ambox ambox-move"><tbody><tr><td class="mbox-text"><div class="mbox-text-span">It has been suggested that this article be split into multiple articles. <span class="date-container"><i>(<span class="date">June 2026</span>)</i></span></div></td></tr></tbody></table>',
      '<h2>Background</h2>',
      '<div class="plainlinks metadata ambox ambox-move"><div class="mbox-text">It has been suggested that this section be merged into Another article.</div></div>',
    ].join('');
    expect(extractContentWarnings(html)).toEqual([
      {
        type: 'ambox-move',
        text: 'It has been suggested that this article be split into multiple articles.',
        date: 'June 2026',
      },
      {
        type: 'ambox-move',
        text: 'It has been suggested that this section be merged into Another article.',
        section: 'Background',
      },
    ]);
  });

  it('excludes ambox-style, ambox-notice, ambox-protection, non-ambox elements, and clean articles', () => {
    expect(extractContentWarnings(STYLE_CLEANUP_HTML)).toEqual([]);
    expect(extractContentWarnings(NOTICE_AND_CONTENT_HTML)).toEqual([
      {
        type: 'ambox-content',
        text: 'This article needs more citations.',
        date: 'September 2018',
      },
    ]);
    const protectionAndNonAmbox = [
      '<table class="plainlinks metadata ambox ambox-protection"><tr><td class="mbox-text">This page is semi-protected.</td></tr></table>',
      '<table class="ambox-content"><tr><td class="mbox-text">Missing whole ambox token.</td></tr></table>',
      '<span class="ambox ambox-delete">Wrong tag name.</span>',
      '<p>Clean article prose.</p>',
    ].join('');
    expect(extractContentWarnings(protectionAndNonAmbox)).toEqual([]);
  });

  it('selects the highest-priority severity class when a banner carries multiple severity tokens', () => {
    const html =
      '<table class="ambox ambox-move ambox-content ambox-delete"><tr><td class="mbox-text">Conflict.</td></tr></table>';
    expect(extractContentWarnings(html)).toEqual([{ type: 'ambox-delete', text: 'Conflict.' }]);
  });

  it('falls back from .mbox-text-span to .mbox-text to banner body, and from .date-container .date to paren-stripped .date-container', () => {
    const html = [
      '<div class="ambox ambox-content"><div class="mbox-text">Needs sources. <span class="date-container"><i>(March 2024)</i></span></div></div>',
      '<div class="ambox ambox-content">Fallback body text. <span class="date-container"><span class="date"></span></span></div>',
    ].join('');
    expect(extractContentWarnings(html)).toEqual([
      { type: 'ambox-content', text: 'Needs sources.', date: 'March 2024' },
      { type: 'ambox-content', text: 'Fallback body text.' },
    ]);
  });

  it('normalizes heading plain text (strips edit-section, hidden spans, inline markup, entities) and ignores commented-out or display:none banners', () => {
    const html = [
      '<!-- <table class="ambox ambox-delete"><tr><td>Commented out</td></tr></table> -->',
      '<h2><i>Pax&nbsp;Romana</i><span class="mw-editsection">[edit]</span><span style="display:none">hidden</span></h2>',
      '<table class="ambox ambox-content" style="display:none"><tr><td class="mbox-text">Hidden banner.</td></tr></table>',
      '<table class="ambox ambox-content"><tr><td class="mbox-text"><div class="mbox-text-span">Disputed &amp;lt;ref&amp;gt; claim.<style>.x{color:red}</style><script>alert(1)</script></div></td></tr></table>',
      '<table class="ambox ambox-content"><tr><td class="mbox-text"><div class="mbox-text-span"><span class="hide-when-compact">Only compact boilerplate.</span></div></td></tr></table>',
    ].join('');
    expect(extractContentWarnings(html)).toEqual([
      {
        type: 'ambox-content',
        text: 'Disputed &lt;ref&gt; claim.',
        section: 'Pax Romana',
      },
    ]);
  });

  it('unwraps nested Multiple issues containers past the first level and preserves document order', () => {
    const html = [
      '<table class="box-Multiple&#95;issues ambox ambox-delete"><tbody><tr><td>',
      '<table class="ambox ambox-multiple&#95;issues ambox-content"><tbody><tr><td>',
      '<table class="ambox ambox-content"><tr><td class="mbox-text">First inner.</td></tr></table>',
      '</td></tr></tbody></table>',
      '<table class="ambox ambox-move"><tr><td class="mbox-text">Second inner.</td></tr></table>',
      '</td></tr></tbody></table>',
    ].join('');
    expect(extractContentWarnings(html)).toEqual([
      { type: 'ambox-content', text: 'First inner.' },
      { type: 'ambox-move', text: 'Second inner.' },
    ]);
  });

  it('honors CSS display cascade, !important, quotes, entities, comments, and custom properties (#135)', () => {
    const html = [
      // Restored heading and banner survive when display:none is overridden.
      '<h2 style="display:none; display:block">Restored <span style="display:none; display:inline-block">Section</span></h2>',
      '<table class="ambox ambox-content" style="display:none; display:table"><tr><td class="mbox-text"><div class="mbox-text-span">Overridden <span style="display:none !important; display:inline-block !important">important</span> <span style="display:inline-block !important; display:none">plain-later</span> <span style="--x-display:none">custom-prop</span> <span style="/* display:none; */ display:inline">commented</span>. <span class="date-container"><span class="date" style=\'display:none; display:inline\'>April 2026</span></span></div></td></tr></table>',
      // Truly hidden banners and elements stay dropped.
      '<table class="ambox ambox-delete" style="display:none; padding:0"><tr><td class="mbox-text">Still hidden plain.</td></tr></table>',
      '<table class="ambox ambox-delete" style="display:none !important; display:table"><tr><td class="mbox-text">Still hidden important.</td></tr></table>',
      '<table class="ambox ambox-delete" style=\'display:none\'><tr><td class="mbox-text">Still hidden single-quoted.</td></tr></table>',
      '<table class="ambox ambox-delete" style="display&#58;none"><tr><td class="mbox-text">Still hidden entity-encoded.</td></tr></table>',
      '<table class="ambox ambox-content" style="display&#58;none; display&#58;table"><tr><td class="mbox-text">Entity restored <span style="display:none; display: ;">empty-override-hidden</span>.</td></tr></table>',
    ].join('');
    expect(extractContentWarnings(html)).toEqual([
      {
        type: 'ambox-content',
        text: 'Overridden important plain-later custom-prop commented.',
        date: 'April 2026',
        section: 'Restored Section',
      },
      {
        type: 'ambox-content',
        text: 'Entity restored .',
        section: 'Restored Section',
      },
    ]);
  });

  describe('linear-time scanner bounds', () => {
    it('stays linear on repeated unclosed <table class="ambox tags without closing >', () => {
      expectLinearGrowth(
        extractContentWarnings,
        (size) => '<table class="ambox '.repeat(size),
        250,
      );
    }, 0);

    it('stays linear on repeated unclosed <table class="ambox ambox-content"> openers without </table>', () => {
      expectLinearGrowth(
        extractContentWarnings,
        (size) => '<table class="ambox ambox-content">'.repeat(size),
        250,
      );
    }, 0);

    it('stays linear on repeated unclosed <h2 and <h2> openers without </h2>', () => {
      expectLinearGrowth(extractContentWarnings, (size) => '<h2 id="s">'.repeat(size), 500);
      expectLinearGrowth(extractContentWarnings, (size) => '<h2 '.repeat(size), 1_000);
    }, 0);

    it('stays linear on nested Multiple issues wrappers and unclosed <small> inside a giant banner', () => {
      expectLinearGrowth(
        extractContentWarnings,
        (size) => `<table class="ambox ambox-multiple_issues">${'<div class="x">'.repeat(size)}`,
        300,
      );
      expectLinearGrowth(
        extractContentWarnings,
        (size) =>
          `<table class="ambox ambox-content"><td class="mbox-text"><div class="mbox-text-span">${'<small>x'.repeat(size)}</div></td></table>`,
        500,
      );
    }, 0);

    it('stays linear on a long line ending in \\ny and repeated whitespace breaks inside a banner', () => {
      expectLinearGrowth(
        extractContentWarnings,
        (size) =>
          `<table class="ambox ambox-content"><td class="mbox-text"><div class="mbox-text-span">${'§1 x'.repeat(size)}\ny</div></td></table>`,
        1_250,
      );
      expectLinearGrowth(
        extractContentWarnings,
        (size) =>
          `<table class="ambox ambox-content"><td class="mbox-text"><div class="mbox-text-span">${'  \r\n'.repeat(size)}word</div></td></table>`,
        1_250,
      );
    }, 0);

    it('stays linear on repeated inline-style declarations and unclosed CSS comments (#135)', () => {
      expectLinearGrowth(
        extractContentWarnings,
        (size) =>
          `<table class="ambox ambox-content" style="${'display:none;display:table;'.repeat(size)}"><td class="mbox-text">x</td></table>`,
        500,
      );
      expectLinearGrowth(
        extractContentWarnings,
        (size) =>
          `<table class="ambox ambox-content" style="${'/* '.repeat(size)}display:none"><td class="mbox-text">x</td></table>`,
        1_250,
      );
    }, 0);
  });
});
