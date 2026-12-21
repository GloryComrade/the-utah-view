import 'dart:async';
import 'dart:convert';

import 'package:collection/collection.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';
import 'package:sign_in_with_apple/sign_in_with_apple.dart';

import '../../features/saved/saved_stories.dart';
import '../api/api_client.dart';
import '../api/models/json_converters.dart';
import '../api/models/models.dart';
import '../api/providers.dart';
import '../storage/key_value_store.dart';
import 'google_auth.dart';

/// A first-party reader account session (email/password or Sign in with Apple).
@immutable
class ReaderAccount {
  const ReaderAccount({
    required this.email,
    required this.name,
    required this.token,
    this.verified = true,
  });

  final String email;
  final String name;

  /// False until the reader opens the confirmation link emailed at sign-up.
  /// The account works meanwhile; it just isn't joined with stories saved
  /// under the same address through Google or Apple.
  final bool verified;

  /// Opaque session token from the Worker, sent as `Authorization: Bearer`.
  final String token;
}

const _kToken = 'account_token';
const _kEmail = 'account_email';
const _kName = 'account_name';
const _kUnverified = 'account_unverified';

/// Email of a session the server stopped accepting, until the reader signs in
/// again or dismisses it by signing in some other way.
const _kExpiredEmail = 'account_expired_email';

class ReaderAccountController extends Notifier<ReaderAccount?> {
  KeyValueStore get _settings => ref.read(appStoresProvider).settings;
  ApiClient get _api => ref.read(apiClientProvider);

  @override
  ReaderAccount? build() {
    final token = _settings.read(_kToken);
    if (token == null || token.isEmpty) return null;
    return ReaderAccount(
      email: _settings.read(_kEmail) ?? '',
      name: _settings.read(_kName) ?? '',
      token: token,
      verified: _settings.read(_kUnverified) != 'true',
    );
  }

  /// Returns null on success, or a reader-facing error message.
  Future<String?> signUp(String email, String password, String name) => _auth(
    '/api/account/signup',
    {'email': email, 'password': password, 'name': name, 'newsletter': true},
  );

  Future<String?> logIn(String email, String password) => _auth(
    '/api/account/login',
    {'email': email, 'password': password, 'newsletter': true},
  );

  /// Sign in with Apple (iOS). The Worker verifies Apple's identity token and
  /// returns an ordinary reader session, so sync and account deletion work the
  /// same as for email accounts. Returns null on success or when the reader
  /// cancelled, else a reader-facing error message.
  Future<String?> signInWithApple() async {
    final AuthorizationCredentialAppleID cred;
    try {
      cred = await SignInWithApple.getAppleIDCredential(
        scopes: const [
          AppleIDAuthorizationScopes.email,
          AppleIDAuthorizationScopes.fullName,
        ],
      );
    } on SignInWithAppleAuthorizationException catch (e) {
      if (e.code == AuthorizationErrorCode.canceled) return null;
      return 'Couldn’t sign in with Apple. Please try again.';
    } on Object {
      return 'Sign in with Apple isn’t available on this device.';
    }
    // Apple sends the name only on the first sign-in.
    final name = [
      cred.givenName,
      cred.familyName,
    ].whereType<String>().where((s) => s.isNotEmpty).join(' ');
    return _auth('/api/account/apple', {
      'identityToken': cred.identityToken,
      'authorizationCode': cred.authorizationCode,
      'name': name,
      'newsletter': true,
    }, unauthorized: 'Couldn’t sign in with Apple. Please try again.');
  }

  Future<String?> _auth(
    String path,
    Map<String, Object?> body, {
    String unauthorized = 'Invalid email or password.',
  }) async {
    try {
      final res = asJsonMap(await _api.postAuthed(path, body));
      final token = coerceJsonString(res?['token']);
      if (token.isEmpty) {
        final err = coerceJsonString(res?['error']);
        return err.isEmpty ? 'Sign-in failed. Please try again.' : err;
      }
      final email = coerceJsonString(res?['email']);
      final name = coerceJsonString(res?['name']);
      await _settings.write(_kToken, token);
      await _settings.write(_kEmail, email);
      await _settings.write(_kName, name);
      await clearExpired();
      final verified = res?['verified'] != false;
      await _writeVerified(verified);
      state = ReaderAccount(
        email: email,
        name: name,
        token: token,
        verified: verified,
      );
      return null;
    } on ApiException catch (e) {
      return switch (e.statusCode) {
        409 => 'An account with that email already exists.',
        401 => unauthorized,
        400 => 'Enter a valid email and a password of at least 8 characters.',
        _ => e.userMessage,
      };
    }
  }

  /// Asks for a password reset email. Returns null when the request was
  /// accepted, else a reader-facing error message. The server answers the same
  /// way whether or not the address has an account.
  Future<String?> requestPasswordReset(String email) async {
    try {
      await _api.postAuthed('/api/account/forgot', {'email': email});
      return null;
    } on ApiException catch (e) {
      return e.userMessage;
    }
  }

  /// Emails the confirmation link again. Returns null when sent, else a
  /// reader-facing error message.
  Future<String?> resendConfirmation() async {
    final token = state?.token;
    if (token == null) return 'You’re not signed in.';
    try {
      await _api.postAuthed('/api/account/verify/resend', const {}, token);
      return null;
    } on ApiException catch (e) {
      if (e.statusCode == 401) await expire(token);
      return e.userMessage;
    }
  }

  /// Records whether the server considers [token]'s email confirmed.
  Future<void> setVerified(String token, bool verified) async {
    final account = state;
    if (account == null ||
        account.token != token ||
        account.verified == verified) {
      return;
    }
    await _writeVerified(verified);
    state = ReaderAccount(
      email: account.email,
      name: account.name,
      token: token,
      verified: verified,
    );
  }

  Future<void> _writeVerified(bool verified) => verified
      ? _settings.delete(_kUnverified)
      : _settings.write(_kUnverified, 'true');

  /// Signs out locally because the server no longer accepts [token], and
  /// remembers whose session it was so the app can ask them to sign in again.
  /// Does nothing if the reader has signed in again since.
  Future<void> expire(String token) async {
    final account = state;
    if (account == null || account.token != token) return;
    await _settings.write(_kExpiredEmail, account.email);
    ref.invalidate(expiredSignInProvider);
    state = null;
    await _deleteSession();
  }

  Future<void> clearExpired() async {
    await _settings.delete(_kExpiredEmail);
    ref.invalidate(expiredSignInProvider);
  }

  Future<void> _deleteSession() async {
    await _settings.delete(_kToken);
    await _settings.delete(_kEmail);
    await _settings.delete(_kName);
    await _settings.delete(_kUnverified);
  }

  Future<void> logOut() async {
    final token = state?.token;
    state = null;
    await _deleteSession();
    if (token != null) {
      try {
        await _api.postAuthed('/api/account/logout', const {}, token);
      } on Object {
        // best effort
      }
    }
  }
}

final readerAccountProvider =
    NotifierProvider<ReaderAccountController, ReaderAccount?>(
      ReaderAccountController.new,
    );

/// The email whose sign-in expired on this phone, or null. Screens use it to
/// ask the reader to sign in again.
final expiredSignInProvider = Provider<String?>((ref) {
  final email = ref.read(appStoresProvider).settings.read(_kExpiredEmail);
  return email == null || email.isEmpty ? null : email;
});

/// Permanently deletes the signed-in reader's account and all server-side
/// data tied to it (saved stories, newsletter subscription), then signs out
/// locally. Returns null on success, or a reader-facing error message.
Future<String?> deleteReaderAccount(WidgetRef ref) async {
  await ref.read(authControllerProvider.notifier).ensureFreshToken();
  final token = ref.read(savedAuthTokenProvider);
  if (token == null) return 'You’re not signed in.';
  try {
    await ref
        .read(apiClientProvider)
        .postAuthed('/api/account/delete', const {}, token);
  } on ApiException catch (e) {
    if (e.statusCode == 401) {
      await ref.read(readerAccountProvider.notifier).expire(token);
      return 'Your sign-in expired. Sign in again, then delete your account.';
    }
    return e.userMessage;
  } on Object {
    return 'Couldn’t delete your account. Check your connection and try again.';
  }
  if (ref.read(readerAccountProvider) != null) {
    await ref.read(readerAccountProvider.notifier).logOut();
  }
  if (ref.read(authControllerProvider).value != null) {
    await ref.read(authControllerProvider.notifier).signOut();
  }
  // The account is gone, so its bookmarks on this phone belong to the reader.
  await ref
      .read(appStoresProvider)
      .settings
      .delete(SavedSync.previousAccountKey);
  return null;
}

/// Who saved-story sync acts for: a reader session, else a Google ID token.
@immutable
class SyncIdentity {
  const SyncIdentity(this.token, this.email);

  final String token;
  final String email;

  @override
  bool operator ==(Object other) =>
      other is SyncIdentity && other.token == token && other.email == email;

  @override
  int get hashCode => Object.hash(token, email);
}

final savedSyncIdentityProvider = Provider<SyncIdentity?>((ref) {
  final acct = ref.watch(readerAccountProvider);
  if (acct != null && acct.token.isNotEmpty) {
    return SyncIdentity(acct.token, acct.email);
  }
  final g = ref.watch(authControllerProvider).value;
  if (g != null && g.idToken.isNotEmpty) {
    return SyncIdentity(g.idToken, g.email);
  }
  return null;
});

/// Token used for saved-story sync and account deletion.
final savedAuthTokenProvider = Provider<String?>(
  (ref) => ref.watch(savedSyncIdentityProvider)?.token,
);

/// The result of a three-way merge of bookmark ids.
@immutable
class SavedIdsMerge {
  const SavedIdsMerge({
    required this.ids,
    required this.toDownload,
    required this.toRemove,
  });

  /// The set both sides should end up with, local order first.
  final List<String> ids;

  /// Saved on another device; fetch and save here.
  final List<String> toDownload;

  /// Removed on another device; remove here too.
  final List<String> toRemove;
}

/// Merges [local] and [remote] against [base], the set both sides agreed on
/// at the last sync (null before the first sync on this device).
///
/// A story saved on either side is kept, and a story removed on either side
/// since [base] is dropped. Without a [base] nothing is dropped: the result is
/// the union, so signing in never loses a bookmark.
SavedIdsMerge mergeSavedIds({
  required List<String> local,
  required List<String> remote,
  Set<String>? base,
}) {
  final localSet = local.toSet();
  final remoteSet = remote.toSet();
  final removedHere = base == null ? <String>{} : base.difference(localSet);
  final removedThere = base == null
      ? <String>{}
      : base.intersection(localSet).difference(remoteSet);
  final ids = <String>{
    for (final id in local)
      if (!removedThere.contains(id)) id,
    for (final id in remote)
      if (!removedHere.contains(id)) id,
  }.toList();
  return SavedIdsMerge(
    ids: ids,
    toDownload: [
      for (final id in ids)
        if (!localSet.contains(id)) id,
    ],
    toRemove: removedThere.toList(),
  );
}

/// Keeps this device's bookmarks and the reader's account in step.
///
/// Every sync reads the server's list first and merges it with the local one
/// (see [mergeSavedIds]), so a save on this phone never wipes what another
/// device saved. Syncs run one at a time.
class SavedSync {
  SavedSync(this._ref);

  final Ref _ref;
  Future<void> _queue = Future.value();
  bool _applyingRemote = false;
  bool _again = false;
  bool _running = false;

  /// The bookmarks both sides agreed on at the last sync. (Version 1.0.0 used
  /// `saved_sync_base:`, which could also hold stories that never downloaded;
  /// reading it would delete them from the account, so it is ignored.)
  static String baseKey(String email) => 'saved_sync_agreed:$email';

  /// The account that signed out of this phone last and the bookmarks that
  /// came from it, so they don't end up in someone else's account.
  static const previousAccountKey = 'saved_sync_previous_account';

  /// Runs a sync now, or once more after the one in progress.
  Future<void> schedule() {
    if (_applyingRemote) return _queue;
    if (_running) {
      _again = true;
      return _queue;
    }
    _running = true;
    return _queue = _run();
  }

  Future<void> _run() async {
    try {
      do {
        _again = false;
        await _syncOnce();
      } while (_again);
    } finally {
      _running = false;
    }
  }

  Future<void> _syncOnce() async {
    if (_ref.read(readerAccountProvider) == null) {
      await _ref.read(authControllerProvider.notifier).ensureFreshToken();
    }
    final who = _ref.read(savedSyncIdentityProvider);
    if (who == null) return;
    final api = _ref.read(apiClientProvider);
    final settings = _ref.read(appStoresProvider).settings;
    final saved = _ref.read(savedStoriesProvider.notifier);
    bool sameReader() =>
        _ref.read(savedSyncIdentityProvider)?.email == who.email;
    try {
      final res = asJsonMap(await api.getAuthed('/api/me/saved', who.token));
      final remote = <String>[
        for (final x in (res?['ids'] as List? ?? const <Object?>[]))
          if (coerceJsonString(x) case final id when id.isNotEmpty) id,
      ];
      if (!sameReader()) return;
      if (res?['verified'] case final bool verified) {
        await _ref
            .read(readerAccountProvider.notifier)
            .setVerified(who.token, verified);
      }
      await _dropPreviousAccount(who.email);
      final rawBase = settings.read(baseKey(who.email));
      final base = rawBase == null
          ? null
          : {
              for (final x in (jsonDecode(rawBase) as List? ?? const []))
                coerceJsonString(x),
            };
      final local = [
        for (final s in _ref.read(savedStoriesProvider)) s.story.id,
      ];
      final merge = mergeSavedIds(local: local, remote: remote, base: base);

      // Stories that couldn't be fetched (offline, or unpublished for now).
      // They stay in the account and out of the agreed set; otherwise the
      // next sync would take them for stories the reader removed here.
      final missing = <String>{};
      _applyingRemote = true;
      try {
        for (final id in merge.toRemove) {
          await saved.remove(id);
        }
        for (final id in merge.toDownload) {
          try {
            final story = asJsonMap(
              await api.getJson('/api/stories/${Uri.encodeComponent(id)}'),
            );
            final detail = story == null ? null : StoryDetail.fromJson(story);
            if (!sameReader()) return;
            if (detail != null && detail.id == id) {
              await saved.save(detail);
            } else {
              missing.add(id);
            }
          } on Object {
            missing.add(id);
          }
        }
      } finally {
        _applyingRemote = false;
      }

      // What the server holds now. It keeps at most 500 stories and answers
      // with the ones it stored.
      var stored = merge.ids.toSet();
      if (!const ListEquality<String>().equals(merge.ids, remote)) {
        final put = asJsonMap(
          await api.putAuthed('/api/me/saved', {'ids': merge.ids}, who.token),
        );
        if (put?['ids'] case final List<Object?> ids) {
          stored = {for (final id in ids) coerceJsonString(id)};
        }
      }
      if (!sameReader()) return;
      final expected = {
        for (final id in merge.ids)
          if (!missing.contains(id)) id,
      };
      await settings.write(
        baseKey(who.email),
        jsonEncode(expected.intersection(stored).toList()),
      );
      // A bookmark the reader changed while this sync was applying the
      // server's list didn't schedule a sync of its own.
      final now = {for (final s in _ref.read(savedStoriesProvider)) s.story.id};
      if (!const SetEquality<String>().equals(now, expected)) {
        _again = true;
      }
    } on ApiException catch (e) {
      // The session ended (they last 30 days). Say so instead of pretending
      // to be signed in. Google tokens renew themselves.
      if (e.statusCode == 401) {
        await _ref.read(readerAccountProvider.notifier).expire(who.token);
      }
    } on Object {
      // Best effort: offline or signed out mid-sync. Local bookmarks are
      // untouched and the next change or launch tries again.
    }
  }

  /// Takes a different reader's synced bookmarks off this phone. They are
  /// still in that reader's account.
  Future<void> _dropPreviousAccount(String email) async {
    final settings = _ref.read(appStoresProvider).settings;
    final raw = settings.read(previousAccountKey);
    if (raw == null) return;
    final previous = asJsonMap(jsonDecode(raw));
    if (coerceJsonString(previous?['email']) != email) {
      final saved = _ref.read(savedStoriesProvider.notifier);
      _applyingRemote = true;
      try {
        for (final id in (previous?['ids'] as List? ?? const <Object?>[])) {
          await saved.remove(coerceJsonString(id));
        }
      } finally {
        _applyingRemote = false;
      }
    }
    await settings.delete(previousAccountKey);
  }
}

/// Syncs bookmarks whenever the reader signs in (or the app opens signed in)
/// and whenever they change. Keep it alive by watching it from a long-lived
/// widget.
final savedSyncProvider = Provider<SavedSync>((ref) {
  final sync = SavedSync(ref);
  ref.listen<SyncIdentity?>(savedSyncIdentityProvider, (previous, next) {
    if (next == null) {
      // Signed out: the next sign-in starts from a plain union again, so
      // stories removed while signed out are never deleted from the account.
      if (previous != null) {
        final settings = ref.read(appStoresProvider).settings;
        final key = SavedSync.baseKey(previous.email);
        final agreed = settings.read(key);
        if (agreed != null) {
          unawaited(
            settings.write(
              SavedSync.previousAccountKey,
              jsonEncode({'email': previous.email, 'ids': jsonDecode(agreed)}),
            ),
          );
        }
        unawaited(settings.delete(key));
      }
    } else if (next.email != previous?.email) {
      unawaited(sync.schedule());
    }
  }, fireImmediately: true);
  ref.listen<List<SavedStory>>(savedStoriesProvider, (_, _) {
    unawaited(sync.schedule());
  });
  return sync;
});
