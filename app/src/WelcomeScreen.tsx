/*
 * Duetto - a permanent voice and video channel for two people.
 * Copyright (C) 2026 Paolo Benvenuto
 *
 * Free software under the GNU General Public License, version 3 or any
 * later version, and with no warranty of any kind. The full text is in
 * the LICENSE file at the root of the project, and at
 * <https://www.gnu.org/licenses/>.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  View, Text, StyleSheet, TextInput, TouchableOpacity, ActivityIndicator,
  ScrollView, KeyboardAvoidingView, Platform, BackHandler, Linking, Clipboard, Alert,
} from 'react-native';
import {
  DuoConfig, displayServer, normalizeServerUrl, isServerConfigured, keyForServer, isStrangeServer,
} from './config';
import { knock, watchDoor, formatInvitation, DoorAnswer } from './door';
import { parseLink, BETA_TESTER_LINK, type DuettoLink } from './links';
import { Scanner, Journal } from 'duetto-platform';
import { normalizeCode, formatCode, isCodeComplete } from './pairing';
import { parseQr, isEmptyPhone, type HandoverQr } from './handover';
import { VERSION_FULL } from './version';
import { t } from './i18n';

/**
 * The first screen: which server, and nothing else until it is needed.
 *
 * It used to be the settings, with every field on show - the card of
 * this phone, the invitation, the key - and a first evening was spent
 * working out which of them mattered. None of them can be known in
 * advance: it depends on what the server is to this phone, and the
 * server is the one that knows. So the name is asked for, the phone
 * knocks, and the answer decides the next step:
 *
 *  - a free server is taken there and then: nothing to ask;
 *  - a server that wants a key asks for the key, and only that;
 *  - a server with an owner who does not know us offers the two ways
 *    in: the invitation, for connections of one's own, or the pairing
 *    code of whoever is calling, which needs nothing else - and, for
 *    the owner on a new phone, the key, which takes the owner's place
 *    once the person has said yes to that.
 *
 * The key is said at the knock it was typed for, and kept nowhere: it
 * is the owner's password (see DuoConfig.serverKey).
 *
 * Whatever the road, it ends at the pairing screen with a word - owner,
 * member, guest - that says which buttons can work there.
 */
type Props = {
  initial: DuoConfig;
  /**
   * The server is written, the role is known: on to the pairing. With
   * a code, the pairing starts at once with it: somebody's guest has
   * typed the eight digits here, and has nothing else to press.
   */
  /** `pub`: the maker's key, when the code came as a link that carried one */
  onDone: (cfg: DuoConfig, answer: DoorAnswer, code?: string, pub?: string, secret?: string) => void;
  /** goes back without touching anything; absent at the first start, which has nowhere to go */
  onClose?: () => void;
  /**
   * A link the phone was opened on - an invitation, or a pairing code
   * read out by somebody. It carries its server, so it is taken as a
   * QR code is: fields filled, and knocked with straight away.
   */
  arrived?: DuettoLink | null;
  /**
   * Opened to accept what somebody handed over - an invitation or a
   * connection, as a link, a QR code or a code read out - from a phone
   * already on a server: one screen that tells them apart.
   */
  accept?: boolean;
  /**
   * A hand-over's code was read: another phone of the same person's
   * gives this one its place. Whether this phone can take it is for
   * the app to say (see isEmptyPhone).
   */
  onHandover?: (qr: HandoverQr) => void;
};

type Step = 'server' | 'knocking' | 'key' | 'stranger' | 'welcomed' | 'accept';

export default function WelcomeScreen({ initial, onDone, onClose, arrived, accept, onHandover }: Props) {
  const [server, setServer] = useState(displayServer(initial.serverUrl));
  const [key, setKey] = useState('');
  /** the server the key in the field is for: it goes there alone, see keyForServer */
  const [keyAt, setKeyAt] = useState(initial.serverUrl);
  // Never the one remembered: an invitation is spent at its first
  // use, and the old one in the field made a "Next" that only knocked
  // again, to be told it was no good.
  const [invitation, setInvitation] = useState('');
  /** the pairing code somebody is reading out, typed right here */
  const [code, setCode] = useState('');
  const [step, setStep] = useState<Step>(accept ? 'accept' : 'server');
  /** what was typed on the accept screen: a code, an invitation, or a whole link */
  const [handed, setHanded] = useState('');
  /** a line under the field: what went wrong, or what the server said */
  const [note, setNote] = useState('');
  const [answer, setAnswer] = useState<DoorAnswer | null>(null);
  /** what just happened at the door, kept for the screen that says so */
  const [welcomed, setWelcomed] = useState<{ a: DoorAnswer; at: string; inv: string } | null>(null);

  const resolved = normalizeServerUrl(server);
  const ready = isServerConfigured({ ...initial, serverUrl: server });

  /** the maker's key that came with the last link, if any */
  const linkPub = useRef('');
  /** and the secret after it, if the link had one: see pairing.ts */
  const linkSecret = useRef('');
  const finishWith = useCallback((
    a: DoorAnswer, withCode: string | undefined, at: string, inv: string,
  ) => {
    onDone({
      ...initial,
      serverUrl: at,
      // Said at the door, and not kept: see DuoConfig.serverKey.
      serverKey: '',
      invitation: inv,
      serverRole: a.role,
    }, a, withCode, withCode ? linkPub.current || undefined : undefined,
    withCode ? linkSecret.current || undefined : undefined);
  }, [initial, onDone]);
  const finish = useCallback((a: DoorAnswer, withCode?: string) => {
    finishWith(a, withCode, resolved, invitation.trim());
  }, [finishWith, resolved, invitation]);

  /**
   * Knocks with what is written now - or with what a QR code has just
   * said, handed in directly, since the fields would not have caught
   * up yet - and goes where the answer says.
   */
  const knockNow = useCallback(async (from: Step, over?: {
    server?: string; invitation?: string; code?: string; pub?: string; secret?: string; claim?: boolean;
  }) => {
    linkPub.current = over?.pub || '';
    linkSecret.current = over?.pub ? over?.secret || '' : '';
    const at = over?.server ? normalizeServerUrl(over.server) : resolved;
    // The house asked for with the key: the owner's road, and not the
    // invitation's - one typed beside it is not spent on the way.
    const claim = !!over?.claim;
    const inv = claim ? '' : (over?.invitation ?? invitation).trim();
    // The field follows the server knocked at: its own key, or none.
    const keyHere = keyForServer(at, { key, at: keyAt }, initial);
    if (normalizeServerUrl(keyAt) !== at) { setKey(keyHere); setKeyAt(at); }
    setStep('knocking');
    setNote('');
    let a: DoorAnswer;
    try {
      a = await knock(at, {
        key: keyHere || undefined,
        claim: claim && !!keyHere,
        invite: inv || undefined,
        name: initial.displayName || undefined,
      });
    } catch (e: any) {
      const why = String(e?.message || '');
      setNote(why === 'unreachable' || why === 'timeout'
        ? t('welcome.unreachable')
        : t('welcome.refused', { why }));
      setStep(from);
      return;
    }
    setAnswer(a);
    // A pairing code read from a QR: the two ways in are settled, and
    // the pairing starts with it, as somebody's guest unless the
    // server already knows us.
    if (over?.code && !a.error) {
      finishWith(a.role === 'stranger' ? { ...a, role: 'guest' } : a, over.code, at, inv);
      return;
    }
    if (a.error === 'bad-key') {
      setNote(t('welcome.keyWrong'));
      setStep(a.hasOwner ? 'stranger' : 'key');
      return;
    }
    if (a.error === 'bad-invite') {
      setNote(t('welcome.invitationWrong', { code: inv }));
      setInvitation('');
      setStep('stranger');
      return;
    }
    if (a.error) {
      setNote(t('welcome.refused', { why: a.error }));
      setStep(from);
      return;
    }
    // An older server, which cannot say what we are: on as before.
    if (a.role === 'unknown') {
      finishWith(a, undefined, at, inv);
      return;
    }
    // In: said in so many words before going on. Whoever has just
    // taken a server, or come in with an invitation, deserves to be
    // told what that means, not to land on a settings screen. Not
    // when nothing has happened, though: the same server confirmed
    // from the settings, and the same word as before, is a look and
    // not an arrival.
    if (a.role === 'owner' || a.role === 'member') {
      const nothingNew = at === initial.serverUrl && a.role === initial.serverRole && !a.adopted;
      if (nothingNew) { finishWith(a, undefined, at, inv); return; }
      setWelcomed({ a, at, inv });
      setStep('welcomed');
      return;
    }
    // A stranger, or somebody's guest with no pair to go to: what is
    // missing depends on the house.
    if (!a.hasOwner && a.needsKey) { setStep('key'); return; }
    if (a.hasOwner) { setStep('stranger'); return; }
    // Free, no key wanted, and still not taken: the server could not
    // write the list. Nothing to do from here but say so.
    setNote(t('welcome.notTaken'));
    setStep('server');
  }, [resolved, key, keyAt, initial, invitation, finishWith]);

  /** A QR code held up by the other phone: server and code, typed by nobody. */
  /** A link of ours, however it came: fields filled, and knocked with. */
  const takeLink = useCallback((link: DuettoLink, from: Step) => {
    setNote('');
    setServer(displayServer(link.serverUrl));
    if (link.kind === 'invite') {
      setInvitation(link.code);
      knockNow(from, { server: link.serverUrl, invitation: link.code });
    } else {
      setCode(link.code);
      knockNow(from, { server: link.serverUrl, code: link.code, pub: link.pub, secret: link.secret });
    }
  }, [knockNow]);

  const scanQr = useCallback(async (from: Step) => {
    setNote('');
    let text = '';
    try {
      text = await Scanner.scan(t('qr.hint'));
    } catch {
      setNote(t('qr.noCamera'));
      return;
    }
    if (!text) return;
    // An old phone's code: not a link, and not for knocking - see handover.ts.
    const handing = parseQr(text);
    if (handing && onHandover) { onHandover(handing); return; }
    const link = parseLink(text);
    if (!link) { setNote(t('qr.notOurs')); return; }
    takeLink(link, from);
  }, [takeLink, onHandover]);

  /**
   * A link from the clipboard: for whoever got it as plain text - a
   * mail that made nothing of it - and has nowhere to put it.
   */
  const pasteLink = useCallback(async (from: Step) => {
    setNote('');
    let text = '';
    try { text = await Clipboard.getString(); } catch { /* nothing there */ }
    const link = parseLink(text);
    if (!link) { setNote(t('qr.nothingToPaste')); return; }
    takeLink(link, from);
  }, [takeLink]);

  /**
   * The server field takes a whole link too: people paste where they
   * can, and the address of an invitation pasted here is the
   * invitation, not a server name to be trimmed.
   */
  const onServerTyped = useCallback((v: string) => {
    const link = parseLink(v);
    if (link) { takeLink(link, 'server'); return; }
    setServer(v);
  }, [takeLink]);

  /**
   * The link the app was opened on, taken once.
   *
   * The same road as the QR code, because it is the same thing said in
   * another way: the server and the code, with nothing to type. Taken
   * once only - the mark is the link itself - or every redraw would
   * knock again.
   */
  const took = useRef('');
  useEffect(() => {
    if (!arrived) return;
    const mark = `${arrived.kind}:${arrived.serverUrl}:${arrived.code}`;
    if (took.current === mark) return;
    took.current = mark;
    setNote('');
    setServer(displayServer(arrived.serverUrl));
    if (arrived.kind === 'invite') setInvitation(arrived.code);
    else setCode(arrived.code);
    const go = () => (arrived.kind === 'invite'
      ? knockNow('server', { server: arrived.serverUrl, invitation: arrived.code })
      : knockNow('server', {
        server: arrived.serverUrl, code: arrived.code, pub: arrived.pub, secret: arrived.secret,
      }));
    /*
     * A server this phone has never been to is asked about first. A
     * link opens the app from anywhere - a message, a page - and a
     * knock shows the phone's card, which a server could hand on to
     * another: whether the link is to be trusted, only the person can
     * tell, from where it came. A phone with no server yet is not
     * asked: its first link is its way in.
     */
    if (!isStrangeServer(initial, arrived.serverUrl)) { go(); return; }
    const no = () => { Journal.mark('link:new-server:no').catch(() => { /* noop */ }); };
    Alert.alert(
      t('welcome.otherServerTitle'),
      t('welcome.otherServerBody', { server: displayServer(arrived.serverUrl) }),
      [
        { text: t('settings.cancel'), style: 'cancel', onPress: no },
        {
          text: t('welcome.otherServerKnock'),
          onPress: () => { Journal.mark('link:new-server:yes').catch(() => { /* noop */ }); go(); },
        },
      ],
      { cancelable: true, onDismiss: no },
    );
  }, [arrived, knockNow, initial]);

  /**
   * The link the page copied, at the first start.
   *
   * Whoever had no Duetto got a link - a code, an invitation - and the
   * page sent them to download it; Android opens the app just installed
   * knowing nothing of that link, and on 26 October the moto opened on
   * "Which server?" with the code to be found again. The download copies
   * the link into the clipboard (see the server's linkPage.js), and here
   * it is taken, as if touched. Only at the very first start - no
   * server yet, no link arriving, nobody accepting - and only if what
   * is there is one of ours: the clipboard holds one thing, the last.
   * A moment late, not at once: Android lets an app read it only once
   * its window has the focus.
   */
  const lookedInClipboard = useRef(false);
  /**
   * Nothing of ours there: maybe nothing came, maybe something else was
   * copied after the download. Said once, at the first start, with the
   * ways back to the link - touching it again, now that Duetto is there,
   * or the keyboard's clipboard history, which no app can read.
   */
  const [noLinkCopied, setNoLinkCopied] = useState(false);
  const gone = useRef(false);
  useEffect(() => () => { gone.current = true; }, []);
  useEffect(() => {
    if (lookedInClipboard.current || arrived || accept || onClose || isServerConfigured(initial)) return;
    lookedInClipboard.current = true;
    // Not cleared on a redraw: it is looked at once, whatever changes.
    setTimeout(() => {
      if (gone.current) return;
      Clipboard.getString().then((text) => {
        const link = parseLink(text);
        if (gone.current || took.current) return;
        if (!link) { setNoLinkCopied(true); return; }
        took.current = `clipboard:${link.kind}:${link.code}`;
        Journal.mark(`link:clipboard:${link.kind}`).catch(() => { /* noop */ });
        takeLink(link, 'server');
      }).catch(() => { /* nothing to read */ });
    }, 800);
  }, [arrived, accept, onClose, initial, takeLink]);

  /**
   * The phone's Back key does what the screen's own "Back" does: from
   * an inner step to the first one, from the first one to wherever one
   * came from. Without this it closed the app.
   */
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (step === 'knocking') return true;
      if (step === 'accept' && onClose) { onClose(); return true; }
      if (step !== 'server') { setNote(''); setWelcomed(null); setStep('server'); return true; }
      if (onClose) { onClose(); return true; }
      return false;
    });
    return () => sub.remove();
  }, [step, onClose]);

  /**
   * On "you are in", a thread at the door: taken off the list while
   * still reading the words, one is told here and not at the next
   * step, when the buttons would already be wrong.
   */
  useEffect(() => {
    if (step !== 'welcomed' || !welcomed) return;
    // Known by its card now: the key has nothing more to do.
    const stop = watchDoor(welcomed.at, { name: initial.displayName || undefined }, (word) => {
      setWelcomed(null);
      setNote(t(word === 'new-owner' ? 'welcome.newOwnerMeanwhile' : 'welcome.removedMeanwhile'));
      setStep('server');
    });
    return stop;
  }, [step, welcomed, initial.displayName]);

  /**
   * The key typed at a house that has an owner: this phone would take
   * the owner's place, and the phone of before would leave the list with
   * its pairs. Right for one's own phone lost, broken or reinstalled;
   * said first, and asked, since it cannot be undone from here.
   */
  const confirmClaim = useCallback(() => {
    const no = () => { Journal.mark('door:claim:no').catch(() => { /* noop */ }); };
    Alert.alert(
      t('welcome.claimTitle'),
      t('welcome.claimBody', { server: displayServer(resolved) }),
      [
        { text: t('settings.cancel'), style: 'cancel', onPress: no },
        {
          text: t('welcome.claimYes'),
          style: 'destructive',
          onPress: () => {
            Journal.mark('door:claim:yes').catch(() => { /* noop */ });
            knockNow('stranger', { claim: true });
          },
        },
      ],
      { cancelable: true, onDismiss: no },
    );
  }, [resolved, knockNow]);

  // --- the screens --------------------------------------------------------
  if (step === 'welcomed' && welcomed) {
    const { a } = welcomed;
    // Taken with the key from a house that had somebody on its list:
    // the phone of before, when there was one, has left it with its
    // pairs, and that is said.
    const claimed = !!a.adopted && a.hasOwner;
    const ownerTitle = claimed ? 'welcome.inOwnerClaimedTitle'
      : a.adopted ? 'welcome.inOwnerTitle' : 'welcome.inOwnerBackTitle';
    const ownerBody = claimed && a.replaced ? 'welcome.inOwnerClaimedBody'
      : a.adopted && !claimed ? 'welcome.inOwnerBody' : 'welcome.inOwnerBackBody';
    const title = a.role === 'owner'
      ? t(ownerTitle)
      : t('welcome.inMemberTitle', { name: a.name || '' });
    const body = a.role === 'owner'
      ? t(ownerBody, { server: displayServer(welcomed.at) })
      : t('welcome.inMemberBody', { server: displayServer(welcomed.at), name: a.name || '' });
    return (
      <Screen>
        <Text style={styles.big}>{a.role === 'owner' ? '\u{1F3E0}' : '\u{1F91D}'}</Text>
        <Text style={styles.title}>{title}</Text>
        <Text style={styles.body}>{body}</Text>
        <Primary
          label={t('welcome.go')}
          onPress={() => finishWith(welcomed.a, undefined, welcomed.at, welcomed.inv)}
        />
      </Screen>
    );
  }

  if (step === 'knocking') {
    return (
      <Screen>
        <ActivityIndicator size="large" color="#2f7cf6" />
        <Text style={[styles.title, { marginTop: 24 }]}>{t('welcome.knocking')}</Text>
        <Text style={styles.body}>{displayServer(resolved)}</Text>
      </Screen>
    );
  }

  if (step === 'key') {
    return (
      <Keyboard>
        <Screen>
          <Text style={styles.big}>{'\u{1F511}'}</Text>
          <Text style={styles.title}>{t('welcome.keyTitle')}</Text>
          <Text style={styles.body}>{t('welcome.keyBody')}</Text>
          <Field
            label={t('settings.serverKey')}
            value={key}
            onChange={setKey}
            placeholder={t('settings.serverKeyPlaceholder')}
            autoFocus
          />
          {note ? <Text style={styles.note}>{note}</Text> : null}
          <Primary label={t('welcome.next')} disabled={!key.trim()} onPress={() => knockNow('key')} />
          <Secondary label={t('welcome.back')} onPress={() => { setNote(''); setStep('server'); }} />
        </Screen>
      </Keyboard>
    );
  }

  if (step === 'accept') {
    /*
     * One field for whatever was handed over, told apart by its shape:
     * eight digits are a pairing code, four-dash-four an invitation, and
     * a whole link is read as the QR code would be. A pairing code from
     * a phone already on the server pairs as what the phone is here;
     * an invitation knocks at its server, this one or another.
     */
    const typed = handed.trim();
    const asLink = parseLink(typed);
    const asCode = normalizeCode(typed);
    const asInvite = formatInvitation(typed, '');
    const isCode = !asLink && /^\d[\d ]*$/.test(typed) && isCodeComplete(asCode);
    const isInvite = !asLink && !isCode && /^[A-Za-z0-9]{4}-?[A-Za-z0-9]{4}$/.test(typed.replace(/\s/g, ''));
    const go = () => {
      setNote('');
      if (asLink) { takeLink(asLink, 'accept'); return; }
      if (isCode) {
        const role = initial.serverRole === 'owner' || initial.serverRole === 'member'
          ? initial.serverRole : 'guest';
        finishWith({ ...(answer || { hasOwner: true, needsKey: false }), role }, asCode, resolved, '');
        return;
      }
      if (isInvite) { setInvitation(asInvite); knockNow('accept', { invitation: asInvite }); return; }
      setNote(t('welcome.acceptUnknown'));
    };
    return (
      <Keyboard>
        <Screen>
          <Text style={styles.big}>{'\u{1F4E8}'}</Text>
          <Text style={styles.title}>{t('welcome.acceptTitle')}</Text>
          <Text style={styles.body}>{t('welcome.acceptBody')}</Text>
          {note ? <Text style={styles.noteBox}>{note}</Text> : null}
          <Primary label={t('qr.scan')} onPress={() => scanQr('accept')} />
          <Primary label={t('qr.paste')} outline onPress={() => pasteLink('accept')} />
          <Field
            below
            label={t('welcome.acceptField')}
            value={handed}
            onChange={setHanded}
            placeholder={t('welcome.acceptPlaceholder')}
            hint={t('welcome.acceptHint')}
          />
          <Primary label={t('welcome.next')} disabled={!typed} onPress={go} />
          {onClose ? <Secondary label={t('welcome.back')} onPress={onClose} /> : null}
        </Screen>
      </Keyboard>
    );
  }

  if (step === 'stranger') {
    const withKey = !!answer?.needsKey;
    return (
      <Keyboard>
        <Screen>
          <Text style={styles.big}>{'\u{1F6AA}'}</Text>
          <Text style={styles.title}>{t('welcome.strangerTitle')}</Text>
          <Text style={styles.body}>{t('welcome.strangerBody')}</Text>
          {/* What went wrong, at the top and in a box: under the field
              it was below the fold of a page that looked reloaded. */}
          {note ? <Text style={styles.noteBox}>{note}</Text> : null}
          {/* The camera first: it takes either - a pairing code or an
              invitation - and whoever is near has nothing to type. */}
          <Primary label={t('qr.scan')} onPress={() => scanQr('stranger')} />
          <Primary label={t('qr.paste')} outline onPress={() => pasteLink('stranger')} />

          {/* The common case first: somebody is reading a code out,
              and the eight digits are all that is needed - typed here,
              and the pairing starts with them. */}
          <Text style={styles.section}>{t('welcome.calledTitle')}</Text>
          <Text style={styles.hint}>{t('welcome.calledHint')}</Text>
          <TextInput
            style={styles.codeInput}
            value={formatCode(code)}
            onChangeText={(v) => setCode(normalizeCode(v))}
            placeholder={t('pairing.codePlaceholder')}
            placeholderTextColor="#3a4353"
            keyboardType="number-pad"
            autoCorrect={false}
            maxLength={9}
          />
          <Primary
            label={t('pairing.pair')}
            disabled={!isCodeComplete(code)}
            onPress={() => finish(
              { ...(answer || { hasOwner: true, needsKey: withKey }), role: 'guest' },
              code,
            )}
          />

          <Text style={styles.section}>{t('welcome.invitedTitle')}</Text>
          <Field
            label={t('settings.invitation')}
            value={invitation}
            onChange={(v) => setInvitation(formatInvitation(v, invitation))}
            placeholder={t('settings.invitationPlaceholder')}
            hint={t('welcome.invitationHint')}
          />
          {withKey ? (
            <Field
              label={t('settings.serverKey')}
              value={key}
              onChange={setKey}
              placeholder={t('settings.serverKeyPlaceholder')}
              hint={t('welcome.ownKeyHint')}
            />
          ) : null}
          {/* Enabled by what is on the screen: a key remembered from
              before, in a field that is not shown, must not make a
              button that only knocks again. */}
          <Primary
            label={t('welcome.next')}
            outline
            disabled={!invitation.trim() && !(withKey && key.trim())}
            onPress={() => (withKey && key.trim() ? confirmClaim() : knockNow('stranger'))}
          />
          <Secondary label={t('welcome.back')} onPress={() => { setNote(''); setStep('server'); }} />
        </Screen>
      </Keyboard>
    );
  }

  return (
    <Keyboard>
      <Screen>
        <Text style={styles.brand}>Duetto</Text>
        <Text style={styles.title}>{t('welcome.serverTitle')}</Text>
        <Text style={styles.body}>{t('welcome.serverBody')}</Text>
        <Field
          label={t('welcome.serverOrLink')}
          value={server}
          onChange={onServerTyped}
          placeholder={t('settings.serverPlaceholder')}
          hint={server.trim()
            ? t('settings.willConnectTo', { url: resolved })
            : t('settings.justTheName')}
          keyboardType="url"
          autoFocus
        />
        {noLinkCopied && !server.trim() ? (
          <View style={styles.linkBox}>
            <Text style={styles.betaBody}>{t('welcome.linkHint')}</Text>
          </View>
        ) : null}
        {/* Changing phone: the old one shows a code, read from here
            with the button below. Only on a phone with nothing on it,
            which is the only one that can take it. */}
        {onHandover && isEmptyPhone(initial) ? (
          <View style={styles.linkBox}>
            <Text style={styles.betaBody}>
              {t('handover.welcomeHint', {
                settings: t('settings.title'),
                tab: t('settings.tabLinks'),
                button: t('handover.button'),
              })}
            </Text>
          </View>
        ) : null}
        {note ? <Text style={styles.note}>{note}</Text> : null}
        <Primary
          label={t('welcome.next')}
          disabled={!ready}
          // The same server, already known: nothing to ask, nothing to
          // rebuild - back where one came from.
          // Only for whoever may open connections there: a guest or a
          // stranger with no pair has the two ways in to see, and going
          // back to the settings would only send them here again.
          onPress={() => (onClose && resolved === initial.serverUrl
            && (initial.serverRole === 'owner' || initial.serverRole === 'member')
            ? onClose()
            : knockNow('server'))}
        />
        {/* Or nothing typed at all: the other phone holds its code up,
            and the server comes with it. */}
        <Primary label={t('qr.scan')} outline onPress={() => scanQr('server')} />
        {/* Or the link came as text: pasted here, it is read as the
            QR code would be. */}
        <Primary label={t('qr.paste')} outline onPress={() => pasteLink('server')} />
        {/* No server at all: Duetto's own is open to beta testers, who
            ask on GitLab and get an invitation with the server inside. */}
        <View style={styles.betaBox}>
          <Text style={styles.betaTitle}>{t('welcome.betaTitle')}</Text>
          <Text style={styles.betaBody}>{t('welcome.betaBody')}</Text>
          <TouchableOpacity
            style={styles.betaButton}
            onPress={() => { Linking.openURL(BETA_TESTER_LINK).catch(() => {}); }}>
            <Text style={styles.betaButtonText}>{t('welcome.betaButton')}</Text>
          </TouchableOpacity>
        </View>
        {onClose ? <Secondary label={t('welcome.back')} onPress={onClose} /> : null}
        <Text style={styles.version}>{VERSION_FULL}</Text>
      </Screen>
    </Keyboard>
  );
}

// --- pieces of interface ----------------------------------------------------

function Keyboard({ children }: { children?: React.ReactNode }) {
  return (
    <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      {children}
    </KeyboardAvoidingView>
  );
}

function Screen({ children }: { children?: React.ReactNode }) {
  return (
    <ScrollView
      style={styles.flex}
      contentContainerStyle={styles.container}
      keyboardShouldPersistTaps="handled">
      {children}
    </ScrollView>
  );
}

function Field(props: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  hint?: string;
  keyboardType?: 'default' | 'url';
  autoFocus?: boolean;
  /** under a button, which leaves no room of its own */
  below?: boolean;
}) {
  return (
    <View style={[styles.field, props.below && styles.fieldBelow]}>
      <Text style={styles.label}>{props.label}</Text>
      <TextInput
        style={styles.input}
        value={props.value}
        onChangeText={props.onChange}
        placeholder={props.placeholder}
        placeholderTextColor="#4a5462"
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType={props.keyboardType}
        autoFocus={props.autoFocus}
      />
      {props.hint ? <Text style={styles.hint}>{props.hint}</Text> : null}
    </View>
  );
}

function Primary(props: { label: string; onPress: () => void; disabled?: boolean; outline?: boolean }) {
  return (
    <TouchableOpacity
      style={[
        styles.button,
        props.outline && styles.buttonOutline,
        props.disabled && styles.buttonDisabled,
      ]}
      disabled={props.disabled}
      onPress={props.onPress}>
      <Text style={[styles.buttonText, props.outline && styles.buttonOutlineText]}>
        {props.label}
      </Text>
    </TouchableOpacity>
  );
}

function Secondary(props: { label: string; onPress: () => void }) {
  return (
    <TouchableOpacity style={styles.link} onPress={props.onPress}>
      <Text style={styles.linkText}>{props.label}</Text>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, backgroundColor: '#0b0e14' },
  container: { padding: 26, paddingTop: 60, paddingBottom: 40, alignItems: 'center' },
  brand: { color: '#fff', fontSize: 34, fontWeight: '800', marginBottom: 22 },
  big: { fontSize: 56, marginBottom: 18 },
  title: { color: '#fff', fontSize: 25, fontWeight: '800', textAlign: 'center' },
  body: {
    color: '#8892a0', fontSize: 15, textAlign: 'center',
    marginTop: 12, marginBottom: 26, lineHeight: 22,
  },
  section: {
    color: '#c9d2de', fontSize: 16, fontWeight: '700', alignSelf: 'flex-start',
    marginTop: 26, marginBottom: 6,
  },
  field: { width: '100%', marginBottom: 6 },
  fieldBelow: { marginTop: 26 },
  label: { color: '#8892a0', fontSize: 13, marginBottom: 6 },
  input: {
    backgroundColor: '#151a23', color: '#fff', borderRadius: 12,
    paddingVertical: 14, paddingHorizontal: 16, fontSize: 17,
    borderWidth: 1, borderColor: '#2a313d',
  },
  codeInput: {
    backgroundColor: '#151a23', color: '#fff', borderRadius: 14,
    paddingVertical: 14, paddingHorizontal: 20, fontSize: 30, fontWeight: '700',
    letterSpacing: 5, textAlign: 'center', borderWidth: 1, borderColor: '#2a313d',
    width: '100%', marginTop: 8, fontVariant: ['tabular-nums'],
  },
  hint: { color: '#6b7686', fontSize: 13, lineHeight: 19, marginTop: 8, alignSelf: 'flex-start' },
  note: { color: '#ffb454', fontSize: 14, lineHeight: 20, marginTop: 10, alignSelf: 'flex-start' },
  noteBox: {
    color: '#ffd28a', fontSize: 15, lineHeight: 21, width: '100%',
    backgroundColor: '#2a2114', borderColor: '#ffb454', borderWidth: 1, borderRadius: 12,
    padding: 14, marginBottom: 14,
  },
  linkBox: {
    width: '100%', marginTop: 14, padding: 14, borderRadius: 12,
    backgroundColor: '#121a27', borderColor: '#27405f', borderWidth: 1,
  },
  betaBox: {
    width: '100%', marginTop: 28, padding: 16, borderRadius: 12,
    backgroundColor: '#121a27', borderColor: '#27405f', borderWidth: 1,
  },
  betaTitle: { color: '#e6ebf2', fontSize: 16, fontWeight: '700', marginBottom: 6 },
  betaBody: { color: '#aab4c2', fontSize: 14, lineHeight: 20 },
  betaButton: {
    marginTop: 12, alignSelf: 'flex-start', paddingVertical: 8, paddingHorizontal: 14,
    borderRadius: 10, borderWidth: 1, borderColor: '#2f7cf6',
  },
  betaButtonText: { color: '#7cc4ff', fontSize: 15, fontWeight: '700' },
  button: {
    backgroundColor: '#2f7cf6', borderRadius: 12, paddingVertical: 16,
    alignItems: 'center', width: '100%', marginTop: 16,
  },
  buttonOutline: { backgroundColor: 'transparent', borderWidth: 1, borderColor: '#2f7cf6' },
  buttonDisabled: { backgroundColor: '#333c4a', borderColor: '#333c4a', opacity: 0.55 },
  buttonText: { color: '#fff', fontSize: 17, fontWeight: '700' },
  buttonOutlineText: { color: '#7cc4ff' },
  link: { marginTop: 22, padding: 10 },
  linkText: { color: '#6b7686', fontSize: 15 },
  version: { color: '#3a4353', fontSize: 12, marginTop: 30 },
});
