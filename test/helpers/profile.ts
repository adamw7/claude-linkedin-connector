/** What LinkedIn's data export has of a profile, going by what others who read them describe, as LinkedIn doesn't document the columns. */
export const PROFILE_FILES = {
  'Profile.csv': [
    'First Name,Last Name,Maiden Name,Address,Birth Date,Headline,Summary,Industry,Zip Code,Geo Location,Twitter Handles,Websites,Instant Messengers',
    'Ada,Lovelace,Byron,"12 St James\'s Square",Dec 10,Analyst of engines,"I write programs.\n\nFor machines, too.",Computing,SW1Y,London,,[PERSONAL:https://ada.example],',
  ].join('\r\n'),
  'Positions.csv': [
    'Company Name,Title,Description,Location,Started On,Finished On',
    'Analytical Engines Ltd,Programmer,"• Notes A to G\n• Bernoulli numbers",London,Jan 1842,',
    'Royal Society,Translator,,London,Oct 1841,Dec 1842',
  ].join('\r\n'),
  // LinkedIn puts notes above the header row of some files.
  'Skills.csv': 'Notes:\r\n"When exporting your data, you may notice that some of it is missing."\r\n\r\nName\r\nMathematics\r\nProgramming\r\n',
  'Languages.csv': 'Name,Proficiency\r\nEnglish,Native or bilingual proficiency\r\nFrench,\r\n',
  'Honors.csv': 'Title,Description,Issued On\r\n',
};

/** The sections of these files, as the connector gives them. */
export const PROFILE = {
  profile: [
    {
      'First Name': 'Ada',
      'Last Name': 'Lovelace',
      Headline: 'Analyst of engines',
      Summary: 'I write programs.\n\nFor machines, too.',
      Industry: 'Computing',
      'Geo Location': 'London',
      Websites: '[PERSONAL:https://ada.example]',
    },
  ],
  positions: [
    { 'Company Name': 'Analytical Engines Ltd', Title: 'Programmer', Description: '• Notes A to G\n• Bernoulli numbers', Location: 'London', 'Started On': 'Jan 1842' },
    { 'Company Name': 'Royal Society', Title: 'Translator', Location: 'London', 'Started On': 'Oct 1841', 'Finished On': 'Dec 1842' },
  ],
  skills: [{ Name: 'Mathematics' }, { Name: 'Programming' }],
  languages: [{ Name: 'English', Proficiency: 'Native or bilingual proficiency' }, { Name: 'French' }],
};
