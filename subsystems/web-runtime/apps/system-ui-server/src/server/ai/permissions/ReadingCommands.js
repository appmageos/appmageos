// The commands a built-in profile runs without asking because they only look at things (security review
// 2026-12-17). A pattern such as "git diff *" says nothing about options, and one option can turn looking into
// writing a file (git diff --output=), starting a program (rg --pre) or reaching another computer
// (systemctl -H). So each command has the short list of options it may have, spelled exactly; an option that is
// not listed, also an abbreviation of it, leaves the built-in rule out and the call is asked like any other.
//
// An option is listed by what follows it: "-l" nothing, "-n=" a value (-n 5, -n5, --lines 5, --lines=5), "-U?" a
// value only when attached (-U3, --color=never), "-L!" a value only as the next word (tree reads -Lo as -L -o), "-#"
// a number by itself (git log -5).

const listOf = (text) => new Map(text.trim().split(/\s+/u).map((entry) => (/[=?!]$/u.test(entry) ? [entry.slice(0, -1), entry.at(-1)] : [entry, ""])));
const NUMBER = /^-?\d+$/u;
/** A value that is the next word: never one that reads like an option, in case the program takes it for one. -1h is a time. */
const isValue = (text) => text !== undefined && (!text.startsWith("-") || text === "-" || /^-\d+ ?[a-z]*$/u.test(text));

/**
 * Whether every option is on the list, read as getopt reads them: -xeu NAME is -x -e -u NAME.
 * `word(text)`: whether a word that is no option is fine.
 */
function withinList(words, options, word = () => true) {
  for (let i = 0; i < words.length; i += 1) {
    const text = words[i];
    if (text === "--") return words.slice(i + 1).every((rest) => word(rest));
    if (text === "-" || !text.startsWith("-")) { if (!word(text)) return false; continue; }
    if (/^-\d+$/u.test(text) && options.has("-#")) continue;
    if (text.startsWith("--")) {
      const at = text.indexOf("=");
      const takes = options.get(at < 0 ? text : text.slice(0, at));
      if (takes === undefined || (at >= 0 && takes === "")) return false;
      if (at < 0 && takes === "=" && !isValue(words[i += 1])) return false;
      continue;
    }
    for (let at = 1; at < text.length; at += 1) {
      const takes = options.get(`-${text[at]}`);
      if (takes === undefined) return false;
      if (takes === "") continue;
      if (takes === "!" && at < text.length - 1) return false;
      if (takes !== "?" && at === text.length - 1 && !isValue(words[i += 1])) return false;
      break; // the rest of the word is its value
    }
  }
  return true;
}

const SYSTEMCTL = listOf("--user -l --full -a --all -n= --lines= -o= --output= --no-pager --no-legend --plain -q --quiet -t= --type= --state= --failed -p= --property= -r --recursive --with-dependencies");
const LOGINCTL = listOf("--no-pager --no-legend -l --full -a --all -p= --property= --value -P= -n= --lines= -o= --output=");
const JOURNALCTL = listOf(`--user --system -u= --unit= --user-unit= -n= --lines= -S= --since= -U= --until= -b? --boot? -p= --priority= -o= --output= --output-fields= --no-pager -l --full
  -a --all -t= --identifier= -f --follow -r --reverse -x --catalog -e --pager-end -q --quiet -k --dmesg -g= --grep= --case-sensitive? --no-hostname --no-tail --no-full --utc --list-boots --disk-usage`);

/** A subcommand as the first word, after at most --user: never found behind an option, whose value it could be. */
const status = (subcommands, options) => (args) => {
  const words = args[0] === "--user" ? args.slice(1) : args;
  return subcommands.includes(words[0]) && withinList(words.slice(1), options);
};

// They name units and sessions, not files, and only print.
const STATUS = {
  systemctl: status(["status", "list-units"], SYSTEMCTL),
  loginctl: status(["list-sessions", "show-session"], LOGINCTL),
  // "-b -1" is the boot before: the one value that may look like an option.
  journalctl: (args) => withinList(args.filter((word, i) => !(["-b", "--boot"].includes(args[i - 1]) && NUMBER.test(word))), JOURNALCTL),
};

const GIT_SHARED = `-p -u -s --patch --no-patch --stat? --shortstat --numstat --dirstat? --summary --name-only --name-status --raw --patch-with-stat -U? --unified= --minimal --patience --histogram --color? --no-color
  --color-words? --word-diff? --word-diff-regex= --check --full-index --binary --abbrev? --no-renames -M? --find-renames? -C? --find-copies? -D -R -a --text -w -b --ignore-all-space --ignore-space-change
  --ignore-space-at-eol --ignore-blank-lines --ignore-cr-at-eol --function-context -W --no-ext-diff --no-textconv --no-prefix --diff-filter= -S= -G= --pickaxe-regex --pickaxe-all --relative? --exit-code --quiet -z
  --submodule? --ignore-submodules? --diff-algorithm= --compact-summary --inter-hunk-context=`;
const GIT_LOG = `${GIT_SHARED} -# -n= --max-count= --skip= --since= --after= --until= --before= --author= --committer= --grep= --all-match --invert-grep -i --regexp-ignore-case -E --extended-regexp -F --fixed-strings
  -P --perl-regexp --merges --no-merges --first-parent --all --branches? --tags? --remotes? --oneline --format= --pretty? --abbrev-commit --no-abbrev-commit --decorate? --no-decorate --date= --graph --follow -L= -c --cc -m
  --reverse --date-order --topo-order --author-date-order --left-right --cherry-pick --cherry-mark --boundary --simplify-by-decoration --full-history --no-walk? -g --walk-reflogs --stdin --notes? --no-notes --source`;
const GIT = {
  status: listOf("-s --short -b --branch --show-stash --porcelain? --long -v --verbose -u? --untracked-files? --ignored? --ignore-submodules? -z --column? --no-column --ahead-behind --no-ahead-behind --renames --no-renames --find-renames?"),
  log: listOf(GIT_LOG), show: listOf(GIT_LOG),
  diff: listOf(`${GIT_SHARED} --cached --staged --merge-base --ours --theirs --base -1 -2 -3 -0`),
};

const FIND_PLAIN = new Set(`-H -L -P -O0 -O1 -O2 -O3 -depth -d -daystart -follow -mount -xdev -noleaf -empty -executable -readable -writable -nouser -nogroup -print -print0 -ls -prune -quit -true -false -not -and -a -or -o`.split(" "));
const FIND_VALUE = /^-(?:i?name|i?path|i?wholename|i?regex|i?lname|regextype|x?type|size|newer|newer[aBcm][aBcmt]|anewer|cnewer|[acm]time|[acm]min|used|user|group|uid|gid|perm|maxdepth|mindepth|links|inum|samefile|fstype|context|printf)$/u;
function findLooks(args) {
  for (let i = 0; i < args.length; i += 1) {
    if (FIND_VALUE.test(args[i])) { i += 1; if (i >= args.length) return false; } else if (args[i].startsWith("-") && !FIND_PLAIN.has(args[i])) return false;
  }
  return true;
}

// Lines by number or text, printed, left out or counted: no w (writes a file), e (runs a command) or r. sed ends a
// text at the next /, also inside [ ].
const sedPrints = (script) => /^[\d$,!+~\s;{}pqdl=]*$/u.test(script.replace(/\/(?:[^\\/\n]|\\[^\n])*\//gu, ""));
const SED = listOf("-n --quiet --silent -E -r --regexp-extended -s --separate -u --unbuffered -z --null-data -e= --expression=");
function sedLooks(args) {
  if (!withinList(args, SED)) return false;
  const scripts = []; const words = [];
  for (let i = 0; i < args.length; i += 1) {
    const attached = /^(?:-[a-zA-Z]*?e|--expression=)(.+)$/su.exec(args[i]);
    if (args[i] === "--") { words.push(...args.slice(i + 1)); break; }
    if (attached) scripts.push(attached[1]);
    else if (args[i] === "--expression" || /^-[a-zA-Z]*e$/u.test(args[i])) scripts.push(args[i += 1]);
    else if (args[i] === "-" || !args[i].startsWith("-")) words.push(args[i]);
  }
  if (!scripts.length) scripts.push(words[0] ?? "");
  return scripts.every(sedPrints);
}

const list = (text, word) => { const options = listOf(text); return (args) => withinList(args, options, word); };
const LOOKS = {
  ...STATUS,
  find: findLooks,
  sed: sedLooks,
  git: (args) => Object.hasOwn(GIT, args[0]) && withinList(args.slice(1), GIT[args[0]]),
  rg: list(`-i -S -s -w -x -v -c -l -n -N -H -I -o -q -u -a -F -P -U -p -0 -L -. --ignore-case --smart-case --case-sensitive --word-regexp --line-regexp --invert-match --count --count-matches --files --files-with-matches
    --files-without-match --line-number --no-line-number --with-filename --no-filename --only-matching --quiet --unrestricted --text --fixed-strings --pcre2 --multiline --multiline-dotall --pretty --null --follow --hidden
    --no-hidden --no-ignore --no-ignore-vcs --no-ignore-parent --no-ignore-global --no-messages --no-config --column --no-column --heading --no-heading --trim --json --stats --type-list --vimgrep --crlf --one-file-system --passthru --block-buffered --line-buffered
    -e= --regexp= -g= --glob= --iglob= --glob-case-insensitive -t= --type= -T= --type-not= -A= --after-context= -B= --before-context= -C= --context= -m= --max-count= -M= --max-columns= -d= --max-depth= --maxdepth= --max-filesize=
    -j= --threads= -r= --replace= -E= --encoding= --sort= --sortr= --color= --colors= --context-separator= --path-separator= -f= --file= --engine=`),
  tree: list("-a -d -f -l -x -i -s -h -D -p -u -g -F -C -n -N -q -r -t -v -c -U -S -A -J -X -L! -I! -P! --noreport --dirsfirst --filesfirst --filelimit= --prune --du --si --gitignore --inodes --device --matchdirs --ignore-case --sort? --charset= --timefmt="),
  date: list("-u --utc --universal -d= --date= -r= --reference= -I? --iso-8601? --rfc-3339= -R --rfc-email", (word) => word.startsWith("+")),
  file: list("-b --brief -i --mime --mime-type --mime-encoding --extension -L --dereference -h --no-dereference -k --keep-going -N --no-pad -r --raw -0 --print0 -F= --separator="),
  ip: (args) => ["addr", "route", "link"].includes(args[0]) && (args.length === 1 || (["show", "list", "ls"].includes(args[1]) && args.slice(2).every((word) => /^[\w.:@/]+$/u.test(word)))),
  // As administrator: only the text form. Its pager runs programs, --file reads one, --clear and --console-* change something.
  dmesg: list("-T --ctime -t --notime -d --show-delta -e --reltime -x --decode -k --kernel -u --userspace -l= --level= -f= --facility= --nopager --color? --time-format= --since= --until=", () => false),
};
/** No option of theirs writes a file, starts a program or changes anything. */
const ANY_OPTION = new Set(["ls", "cat", "head", "tail", "wc", "df", "du", "ps", "free", "uname", "id", "sleep", "which", "command", "type", "stat", "lsblk", "grep", "echo", "printenv"]);

/** Whether this command is known to only look, with every option it has here. A program not named above is not. */
export const onlyLooks = (argv) => (Object.hasOwn(LOOKS, argv[0]) ? LOOKS[argv[0]](argv.slice(1)) : ANY_OPTION.has(argv[0]));
/** Whether it only prints what units and sessions do, or the kernel log: the built-in rules outside the sandbox and as administrator. */
export const onlyStatus = (argv) => (Object.hasOwn(STATUS, argv[0]) || argv[0] === "dmesg") && LOOKS[argv[0]](argv.slice(1));
/** Whether the options of this program decide what it does (it has a list above). */
export const optionsDecide = (program) => Object.hasOwn(LOOKS, program);
