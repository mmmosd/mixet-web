#!/usr/bin/perl
# mixet → rekordbox on Mac. Started by "mixet 적용 (Mac).command" next to the tracks (this file is in the
# hidden .mixet folder). The same steps as apply.ps1 on Windows:
#  1. The tracks are copied to ~/Music/mixet/<playlist> (unless they already are in the Music folder), so
#     rekordbox keeps finding them after the download is cleaned up.
#  2. The playlist joins ~/Music/mixet/rekordbox.xml: one file for all mixet playlists, which rekordbox is
#     pointed at once (its path goes to the clipboard), with each track's hot and memory cues and loops.
#  3. A dialog says what to click in rekordbox (the one-time setup the first time) and opens rekordbox.
# Only modules that come with macOS's Perl. Paths are kept as UTF-8 bytes; text is decoded for printing.
use strict;
use warnings;
use utf8;
use Encode qw(encode decode);
use File::Basename qw(dirname);
use File::Path qw(make_path);
use File::Copy qw(copy);
use File::Glob qw(bsd_glob);
use Cwd qw(abs_path);
use JSON::PP qw(decode_json);
use POSIX qw(strftime);

sub fs { return encode('UTF-8', $_[0]) }
sub ch { my $value = shift; return utf8::is_utf8($value) ? $value : decode('UTF-8', $value) }
sub say_text { print encode('UTF-8', join('', @_)), "\n" }
sub slurp { my $path = shift; open(my $fh, '<:raw', $path) or die "cannot read $path\n"; local $/; my $data = <$fh>; close $fh; return $data }
sub spew { my ($path, $data) = @_; open(my $fh, '>:raw', $path) or die "cannot write $path\n"; print $fh $data; close $fh }

my $here = dirname(abs_path($0));
my $root = dirname($here);
my $manifest = decode_json(slurp("$here/manifest.json"));
my $music = "$ENV{HOME}/Music";
my $home_mixet = "$music/mixet";
my $data = "$home_mixet/.mixet";
make_path($data);

# ---------- 1. Tracks ----------
say_text('mixet → rekordbox: ' . $manifest->{playlist});
my $library;
if (index("$root/", "$music/") == 0) {
  $library = $root;
} else {
  $library = "$home_mixet/" . fs($manifest->{folder});
  make_path($library);
  my $n = 0;
  for my $track (@{ $manifest->{tracks} }) {
    my $file = fs($track->{file});
    copy("$root/$file", "$library/$file") or die encode('UTF-8', "복사하지 못했습니다: $track->{file}\n");
    $n += 1;
    print encode('UTF-8', "\r  복사 중 $n/" . scalar(@{ $manifest->{tracks} }));
  }
  print "\n";
}
say_text('  곡: ' . ch($library));

# ---------- 2. rekordbox.xml ----------
my $fragments = "$data/rekordbox";
make_path($fragments);
sub uri_part { my $value = encode('UTF-8', shift); $value =~ s/([^A-Za-z0-9\-._~])/sprintf('%%%02X', ord $1)/ge; return $value }
my $folder_url = 'file://localhost/' . join('/', map { uri_part($_) } grep { length } split m{/}, ch($library));
my $fragment = decode('UTF-8', slurp("$here/rekordbox-tracks.xml"));
$fragment =~ s/__MIXET_DIR__/$folder_url/g;
spew("$fragments/" . fs($manifest->{folder}) . '.xml', encode('UTF-8', $fragment));
# Every mixet playlist into one rekordbox.xml (a track in several playlists is one collection entry).
my (%ids, $collection, $nodes);
$collection = '';
$nodes = '';
my $playlists = 0;
for my $file (sort { $a cmp $b } bsd_glob("$fragments/*.xml")) {
  my $text = decode('UTF-8', slurp($file));
  my ($name) = $text =~ /^PLAYLIST\t([^\r\n]*)/m;
  my @keys;
  while ($text =~ /(<TRACK TrackID="__ID__".*?<\/TRACK>)/gs) {
    my $block = $1;
    my ($location) = $block =~ /Location="([^"]*)"/;
    if (!exists $ids{$location}) {
      $ids{$location} = scalar(keys %ids) + 1;
      (my $numbered = $block) =~ s/TrackID="__ID__"/TrackID="$ids{$location}"/;
      $collection .= "    $numbered\n";
    }
    push @keys, $ids{$location};
  }
  $nodes .= qq(      <NODE Name="$name" Type="1" KeyType="0" Entries=") . scalar(@keys) . qq(">\n);
  $nodes .= qq(        <TRACK Key="$_"/>\n) for @keys;
  $nodes .= "      </NODE>\n";
  $playlists += 1;
}
my $xml = qq(<?xml version="1.0" encoding="UTF-8"?>\n<DJ_PLAYLISTS Version="1.0.0">\n  <PRODUCT Name="mixet" Version="1.0" Company="mixet"/>\n)
  . '  <COLLECTION Entries="' . scalar(keys %ids) . qq(">\n$collection  </COLLECTION>\n  <PLAYLISTS>\n)
  . qq(    <NODE Type="0" Name="ROOT" Count="$playlists">\n$nodes    </NODE>\n  </PLAYLISTS>\n</DJ_PLAYLISTS>\n);
my $xml_path = "$home_mixet/rekordbox.xml";
spew($xml_path, encode('UTF-8', $xml));
if (open(my $clip, '|-', 'pbcopy')) { print $clip $xml_path; close $clip }
say_text('  rekordbox.xml: ' . ch($xml_path));

# ---------- 3. What to do in rekordbox ----------
my $setup_mark = "$data/rekordbox-setup";
my $count = scalar @{ $manifest->{tracks} };
my $import = qq(왼쪽 목록의 "rekordbox xml" 옆 새로 고침(↻) → 재생 목록 → "$manifest->{playlist}" 오른쪽 클릭 → "컬렉션으로 가져오기".\n)
  . '이미 있는 곡이면 "덮어쓰기"를 고르세요. 핫 큐와 메모리 큐가 같은 위치에 들어가고, 루프 구간도 함께 적용됩니다.';
my $message = -e $setup_mark
  ? qq("$manifest->{playlist}" 재생 목록을 추가했습니다 (곡 ${count}개).\n\n$import)
  : "곡 ${count}개와 재생 목록을 준비했습니다.\n\n[처음 한 번만] rekordbox에서:\n"
    . '1. 환경설정 → 고급 → 데이터베이스 → rekordbox xml의 "Imported Library" 칸에 Cmd+V' . "\n"
    . '   (경로가 복사돼 있습니다: ' . ch($xml_path) . ")\n"
    . '2. 환경설정 → 보기 → 레이아웃에서 "rekordbox xml"을 켭니다.' . "\n\n그다음 (매번): $import";
spew($setup_mark, strftime('%Y-%m-%dT%H:%M:%S', localtime));
say_text('');
say_text($message);
# A dialog with a button that opens rekordbox (the newest one in Applications). The message goes to
# osascript as an argument, so no quoting is involved.
my $answer = '';
my @dialog = ('osascript', '-e', 'on run argv', '-e', 'display dialog (item 1 of argv) with title "mixet → rekordbox" buttons {"닫기", "rekordbox 열기"} default button 2', '-e', 'end run', $message);
if (open(my $dialog, '-|', map { fs($_) } @dialog)) {
  local $/;
  $answer = <$dialog> // '';
  close $dialog;
}
if (decode('UTF-8', $answer) =~ /rekordbox/) {
  my @apps = sort { $b cmp $a } grep { -d } (bsd_glob('/Applications/rekordbox*/rekordbox.app'), bsd_glob('/Applications/rekordbox*.app'));
  if (@apps) { system('open', $apps[0]) } else { say_text('rekordbox를 찾지 못했습니다. 직접 열어 주세요.') }
}
